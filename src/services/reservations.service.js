import {
  Timestamp,
  arrayUnion,
  collection,
  doc,
  getDoc,
  getDocs,
  onSnapshot,
  query,
  runTransaction,
  serverTimestamp,
  where,
  writeBatch,
} from "firebase/firestore";

import { db } from "../firebase/firebase";
import { STORE_ID } from "./categories.service";
import {
  getEffectiveProductPromotion,
} from "./products.service";
import {
  getCustomerDocumentId,
  normalizeCustomerDocument,
  normalizeCustomerPhone,
} from "./customers.service";
import {
  CASH_BALANCE_METHODS,
  getBogotaBusinessDate,
  getCashSessionId,
} from "./cash.service";

const DEFAULT_RESERVATION_DAYS = 7;
const DEFERRED_PAYMENT_METHODS = ["addi", "sistecredito"];
const VALID_FINAL_PAYMENT_METHODS = [
  ...CASH_BALANCE_METHODS,
  ...DEFERRED_PAYMENT_METHODS,
];

function isDeferredPaymentMethod(value) {
  return DEFERRED_PAYMENT_METHODS.includes(String(value || "").trim());
}

function validateFinalPaymentMethod(value) {
  const method = String(value || "").trim() || "efectivo";

  if (!VALID_FINAL_PAYMENT_METHODS.includes(method)) {
    throw new Error("El método de pago final no es válido.");
  }

  return method;
}

const DEFERRED_PROVIDER_LABELS = {
  addi: "Addi",
  sistecredito: "Sistecrédito",
};

/*
 * Suma lo que un apartado tiene con financiera (Addi o Sistecrédito).
 * Un apartado solo puede usar una financiera.
 */
function getDeferredSummary(entries = []) {
  const totals = new Map();

  (Array.isArray(entries) ? entries : []).forEach((entry) => {
    const method = safeString(entry?.paymentMethod || entry?.method);
    const amount = Math.max(safeNumber(entry?.amount), 0);

    if (!isDeferredPaymentMethod(method) || amount <= 0) return;

    totals.set(method, (totals.get(method) || 0) + amount);
  });

  const providers = [...totals.keys()];
  const provider = providers[0] || "";

  return {
    providers,
    provider,
    amount: provider ? totals.get(provider) : 0,
  };
}

/*
 * Pago mixto de un apartado: varias líneas {paymentMethod, amount}.
 * Acepta métodos inmediatos y una sola financiera (Addi o Sistecrédito).
 */
function normalizeReservationPaymentLines(lines = []) {
  const clean = [];
  const seen = new Set();

  (Array.isArray(lines) ? lines : []).forEach((line) => {
    const amount = Math.max(safeNumber(line?.amount), 0);

    if (amount <= 0) return;

    const method = validateFinalPaymentMethod(
      line?.paymentMethod || line?.method
    );

    if (seen.has(method)) {
      throw new Error("No repitas el mismo método en el pago mixto.");
    }

    seen.add(method);
    clean.push({ paymentMethod: method, amount });
  });

  if (getDeferredSummary(clean).providers.length > 1) {
    throw new Error(
      "Un apartado solo puede usar una financiera: Addi o Sistecrédito, no las dos."
    );
  }

  return clean;
}

function safeString(value) {
  return String(value || "").trim();
}

function safeNumber(value, fallback = 0) {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

function normalizePromotionVariants(product = {}, variants = []) {
  const source = Array.isArray(product.promotionVariants)
    ? product.promotionVariants
    : [];

  return source
    .map((item) => {
      const variantId = safeString(
        item?.variantId || item?.id
      );
      const size = normalizeSize(item?.size);
      const variant =
        variants.find(
          (candidate) =>
            (variantId &&
              candidate.id === variantId) ||
            normalizeSize(candidate.size) ===
              size
        ) || null;

      if (!variant) {
        return null;
      }

      const quantity = Math.min(
        Math.max(
          Math.trunc(
            safeNumber(
              item?.quantity ?? item?.stock
            )
          ),
          0
        ),
        Math.max(
          Math.trunc(
            safeNumber(variant.stock)
          ),
          0
        )
      );

      if (quantity <= 0) {
        return null;
      }

      return {
        variantId: variant.id,
        size: variant.size,
        quantity,
      };
    })
    .filter(Boolean);
}

function getPromotionStockForVariant(
  promotionVariants = [],
  variant
) {
  const match = promotionVariants.find(
    (item) =>
      item.variantId === variant?.id ||
      normalizeSize(item.size) ===
        normalizeSize(variant?.size)
  );

  return Math.max(
    Math.trunc(
      safeNumber(match?.quantity)
    ),
    0
  );
}

function getPromotionTotalStock(
  promotionVariants = []
) {
  return promotionVariants.reduce(
    (total, item) =>
      total +
      Math.max(
        Math.trunc(
          safeNumber(item.quantity)
        ),
        0
      ),
    0
  );
}

function isPromotionProduct(
  product = {},
  promotionVariants = []
) {
  return (
    Boolean(product?.isPromotion) &&
    safeNumber(product?.promotionPrice) > 0 &&
    getPromotionTotalStock(
      promotionVariants
    ) > 0
  );
}

function normalizeDays(value, fallback = DEFAULT_RESERVATION_DAYS) {
  const days = Math.trunc(safeNumber(value, fallback));
  return Math.min(Math.max(days, 1), 365);
}

function normalizeDiscount(value, subtotal = 0) {
  const cleanSubtotal = Math.max(safeNumber(subtotal), 0);
  const discount = Math.max(safeNumber(value), 0);

  if (discount > cleanSubtotal) {
    throw new Error(
      "El descuento no puede superar el subtotal del apartado."
    );
  }

  return discount;
}

function getReservationLineKey({
  productId,
  variantId,
  isPromotion = false,
} = {}) {
  return [
    safeString(productId),
    safeString(variantId) || "legacy-variant",
    isPromotion ? "promo" : "normal",
  ].join("__");
}

function normalizeSize(value) {
  const clean = safeString(value);
  if (!clean) return "Talla única";

  const normalized = clean.toUpperCase();

  if (
    normalized === "TALLA UNICA" ||
    normalized === "TALLA ÚNICA" ||
    normalized === "UNICA" ||
    normalized === "ÚNICA"
  ) {
    return "Talla única";
  }

  return clean;
}

function normalizeVariants(product = {}) {
  if (Array.isArray(product.variants) && product.variants.length > 0) {
    return product.variants.map((variant, index) => {
      const stock = Math.max(
        Math.trunc(safeNumber(variant.stock)),
        0
      );

      return {
        ...variant,
        id: safeString(variant.id) || `variant-${index + 1}`,
        size: normalizeSize(variant.size),
        stock,
        barcode: safeString(variant.barcode),
        ...(variant?.printedLabels !== undefined
          ? {
              printedLabels: Math.min(
                Math.max(
                  Math.trunc(
                    safeNumber(variant.printedLabels)
                  ),
                  0
                ),
                stock
              ),
            }
          : {}),
      };
    });
  }

  return [
    {
      id: "legacy-variant",
      size: normalizeSize(product.size),
      stock: Math.max(Math.trunc(safeNumber(product.stock)), 0),
      barcode: safeString(product.barcode),
      printedLabels: 0,
    },
  ];
}

function calculateTotalStock(variants = []) {
  return variants.reduce(
    (total, variant) => total + Math.max(safeNumber(variant.stock), 0),
    0
  );
}

function getProductCoverRecord(product = {}) {
  if (Array.isArray(product.images) && product.images.length > 0) {
    return (
      product.images.find((image) => image?.type === "cover") ||
      product.images.find((image) => image?.isCover === true) ||
      product.images[0]
    );
  }

  return null;
}

function getProductCoverUrl(product = {}) {
  const cover = getProductCoverRecord(product);
  return cover ? safeString(cover.url) : safeString(product.imageUrl);
}

// Miniatura liviana para listas; vacía si el producto aún no tiene.
function getProductCoverThumbnailUrl(product = {}) {
  const cover = getProductCoverRecord(product);
  return cover
    ? safeString(cover.thumbnailUrl)
    : safeString(product.coverThumbnailUrl);
}

function validateCustomer({
  customerId = "",
  customerName,
  customerDocument,
  customerPhone = "",
  storeId = STORE_ID,
}) {
  const cleanName = safeString(customerName);
  const cleanDocument = normalizeCustomerDocument(customerDocument);
  const cleanPhone = normalizeCustomerPhone(customerPhone);

  if (!cleanDocument) {
    throw new Error("Debes escribir la cédula del cliente.");
  }

  const expectedCustomerId = getCustomerDocumentId(
    cleanDocument,
    storeId
  );

  if (
    safeString(customerId) &&
    safeString(customerId) !== expectedCustomerId
  ) {
    throw new Error(
      "La cédula seleccionada no coincide con el cliente del apartado."
    );
  }

  return {
    customerId: expectedCustomerId,
    customerName: cleanName,
    customerDocument: cleanDocument,
    customerPhone: cleanPhone,
  };
}

function normalizeCartItems(items = []) {
  if (!Array.isArray(items) || items.length === 0) {
    throw new Error("Agrega al menos un producto al apartado.");
  }

  return items.map((item, index) => {
    const isManual =
      Boolean(item?.isManual) ||
      safeString(item?.pricingMode) === "manual";

    const size = normalizeSize(item.size || item.productSize);
    const quantity = Math.trunc(safeNumber(item.quantity, 1));

    if (!Number.isInteger(quantity) || quantity <= 0) {
      throw new Error(
        `La cantidad de la línea ${index + 1} debe ser un entero mayor a cero.`
      );
    }

    if (isManual) {
      const productName = safeString(item.productName);

      if (!productName) {
        throw new Error(
          `Escribe el nombre del producto rápido de la línea ${index + 1}.`
        );
      }

      const unitPrice = Math.max(safeNumber(item.unitPrice), 0);

      if (unitPrice <= 0) {
        throw new Error(
          `El precio de venta del producto rápido de la línea ${index + 1} debe ser mayor a cero.`
        );
      }

      return {
        isManual: true,
        manualLineId:
          safeString(item.manualLineId) ||
          `manual-${Date.now()}-${index}-${Math.random()
            .toString(36)
            .slice(2, 7)}`,
        productId: "",
        variantId: "",
        productName,
        productCode: safeString(item.productCode),
        size,
        quantity,
        unitPrice,
        costPrice: Math.max(safeNumber(item.costPrice), 0),
        note: safeString(item.note || item.manualNote),
        isPromotion: false,
        pricingMode: "manual",
      };
    }

    const productId = safeString(item.productId);
    const variantId = safeString(item.variantId);

    if (!productId) {
      throw new Error(`El producto de la línea ${index + 1} no es válido.`);
    }

    if (!variantId) {
      throw new Error(`La talla de la línea ${index + 1} no es válida.`);
    }

    return {
      isManual: false,
      productId,
      variantId,
      size,
      quantity,
      isPromotion:
        Boolean(item.isPromotion) ||
        safeString(item.pricingMode) ===
          "promotion",
    };
  });
}

function createGroupNumber(groupRef) {
  return `AP-${groupRef.id.slice(0, 8).toUpperCase()}`;
}

function getSaleCounterRef(storeId) {
  return doc(db, "counters", `sales_${storeId}`);
}

function formatSaleNumber(number) {
  return `V-${String(number).padStart(6, "0")}`;
}

async function getNextSaleNumber(transaction, storeId) {
  const counterRef = getSaleCounterRef(storeId);
  const counterSnapshot = await transaction.get(counterRef);
  const lastNumber = Number(counterSnapshot.data()?.lastNumber || 0);
  const number = lastNumber + 1;

  return {
    counterRef,
    number,
    saleNumber: formatSaleNumber(number),
  };
}

async function getOpenCashSessionForToday(transaction, storeId) {
  const businessDate = getBogotaBusinessDate();
  const sessionId = getCashSessionId({ storeId, businessDate });
  const sessionRef = doc(db, "cashSessions", sessionId);
  const snapshot = await transaction.get(sessionRef);

  if (!snapshot.exists()) {
    throw new Error(
      "Debes abrir la caja de hoy antes de registrar pagos o finalizar este apartado."
    );
  }

  const session = snapshot.data();

  if (session.status !== "open" || session.businessDate !== businessDate) {
    throw new Error("La caja de hoy no está abierta.");
  }

  return {
    sessionId,
    sessionRef,
    session,
    businessDate,
  };
}

function groupPaymentEntries(entries = []) {
  const grouped = new Map();

  entries.forEach((entry) => {
    const amount = Math.max(safeNumber(entry?.amount), 0);
    const method = safeString(entry?.paymentMethod || entry?.method) || "otro";

    if (amount <= 0) return;

    const current = grouped.get(method) || {
      method,
      amount: 0,
    };

    current.amount += amount;
    grouped.set(method, current);
  });

  return Array.from(grouped.values());
}

function mapSnapshot(snapshot) {
  return snapshot.docs
    .map((item) => ({
      id: item.id,
      ...item.data(),
    }))
    .sort((a, b) => {
      const dateA = a.reservedAt?.seconds || a.createdAt?.seconds || 0;
      const dateB = b.reservedAt?.seconds || b.createdAt?.seconds || 0;
      return dateB - dateA;
    });
}

function buildPaymentEntry({
  amount,
  paymentMethod,
  notes = "",
  actor = null,
  type = "payment",
  cashSessionId = "",
  businessDate = "",
  cashMovementId = "",
}) {
  return {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    amount: Math.max(safeNumber(amount), 0),
    paymentMethod: safeString(paymentMethod) || "efectivo",
    notes: safeString(notes),
    type,
    createdAt: Timestamp.now(),
    cashSessionId: safeString(cashSessionId),
    businessDate: safeString(businessDate),
    cashMovementId: safeString(cashMovementId),
    actorUid: actor?.uid || "",
    actorName: actor?.name || "",
    actorEmail: actor?.email || "",
  };
}

export function subscribeReservations(callback, onError, storeId = STORE_ID) {
  const q = query(
    collection(db, "reservations"),
    where("storeId", "==", storeId)
  );

  return onSnapshot(
    q,
    (snapshot) => callback(mapSnapshot(snapshot)),
    (error) => {
      console.error("Error escuchando apartados:", error);
      if (onError) onError(error);
    }
  );
}

export function subscribeReservationGroups(callback, onError, storeId = STORE_ID) {
  const q = query(
    collection(db, "reservationGroups"),
    where("storeId", "==", storeId)
  );

  return onSnapshot(
    q,
    (snapshot) => callback(mapSnapshot(snapshot)),
    (error) => {
      console.error("Error escuchando grupos de apartados:", error);
      if (onError) onError(error);
    }
  );
}

export function subscribeReservationSettings(callback, onError, storeId = STORE_ID) {
  const settingsRef = doc(db, "reservationSettings", storeId);

  return onSnapshot(
    settingsRef,
    (snapshot) => {
      callback({
        id: snapshot.id,
        storeId,
        defaultReservationDays: DEFAULT_RESERVATION_DAYS,
        ...(snapshot.exists() ? snapshot.data() : {}),
      });
    },
    (error) => {
      console.error("Error escuchando configuración de apartados:", error);
      if (onError) onError(error);
    }
  );
}

export async function updateReservationSettings({
  storeId = STORE_ID,
  defaultReservationDays,
  actor = null,
  clientVisitorId = "",
  clientSessionId = "",
}) {
  const cleanStoreId = safeString(storeId) || STORE_ID;
  const days = normalizeDays(defaultReservationDays);
  const settingsRef = doc(db, "reservationSettings", cleanStoreId);

  await runTransaction(db, async (transaction) => {
    transaction.set(
      settingsRef,
      {
        storeId: cleanStoreId,
        defaultReservationDays: days,
        updatedAt: serverTimestamp(),
        updatedByUid: actor?.uid || "",
        updatedByName: actor?.name || "",
        updatedByEmail: actor?.email || "",
      },
      { merge: true }
    );
  });

  return days;
}

export async function createReservationCart({
  items = [],
  customerId = "",
  customerName,
  customerDocument,
  customerPhone = "",
  storeId = STORE_ID,
  source = "catalog-cart",
  reservationDays,
  initialPayment = 0,
  initialPaymentMethod = "efectivo",
  initialPayments = null,
  discount = 0,
  notes = "",
  actor = null,
  clientVisitorId = "",
  clientSessionId = "",
}) {
  const cleanStoreId = safeString(storeId) || STORE_ID;
  const normalizedItems = normalizeCartItems(items);
  const customer = validateCustomer({
    customerId,
    customerName,
    customerDocument,
    customerPhone,
    storeId: cleanStoreId,
  });
  /*
   * El pago inicial puede ser mixto (initialPayments) e incluir una parte con
   * Addi o Sistecrédito. Esa parte queda pendiente en Financiaciones como
   * "Apartado" y se reconoce cuando el apartado se convierte en venta.
   */
  const initialPaymentLines = normalizeReservationPaymentLines(
    Array.isArray(initialPayments) && initialPayments.length > 0
      ? initialPayments
      : [{ paymentMethod: initialPaymentMethod, amount: initialPayment }]
  );
  const initialDeferred = getDeferredSummary(initialPaymentLines);

  if (initialDeferred.provider && source !== "manual") {
    throw new Error(
      "Addi y Sistecrédito solo se pueden usar en apartados creados en la tienda."
    );
  }

  const requestedInitialPayment = initialPaymentLines.reduce(
    (total, line) => total + line.amount,
    0
  );

  return runTransaction(db, async (transaction) => {
    const settingsRef = doc(db, "reservationSettings", cleanStoreId);
    const settingsSnap = await transaction.get(settingsRef);
    const shouldResolveCustomerNow =
      source === "manual" || Boolean(actor?.uid);

    const customerRef = shouldResolveCustomerNow
      ? doc(db, "customers", customer.customerId)
      : null;

    const customerSnapshot = customerRef
      ? await transaction.get(customerRef)
      : null;

    const defaultDays = normalizeDays(
      settingsSnap.exists()
        ? settingsSnap.data()?.defaultReservationDays
        : DEFAULT_RESERVATION_DAYS
    );

    const finalReservationDays = normalizeDays(reservationDays, defaultDays);
    const expiresAtDate = new Date(
      Date.now() + finalReservationDays * 24 * 60 * 60 * 1000
    );

    let finalCustomerName = customer.customerName;
    let finalCustomerPhone = customer.customerPhone;
    let shouldCreateCustomer = false;

    if (customerSnapshot?.exists()) {
      const existingCustomer = customerSnapshot.data();

      if (safeString(existingCustomer.storeId) !== cleanStoreId) {
        throw new Error(
          "El cliente encontrado no pertenece a esta tienda."
        );
      }

      finalCustomerName =
        safeString(existingCustomer.fullName) || finalCustomerName;
      finalCustomerPhone =
        normalizeCustomerPhone(existingCustomer.phone) || finalCustomerPhone;
    } else if (shouldResolveCustomerNow) {
      if (!finalCustomerName) {
        throw new Error(
          "Completa el nombre del cliente para registrar esta cédula."
        );
      }

      shouldCreateCustomer = true;
    }

    const groupRef = doc(collection(db, "reservationGroups"));
    const groupNumber = createGroupNumber(groupRef);

    const normalProductIds = [
      ...new Set(
        normalizedItems
          .filter((item) => !item.isManual)
          .map((item) => item.productId)
          .filter(Boolean)
      ),
    ];

    const productRefs = normalProductIds.map((productId) =>
      doc(db, "products", productId)
    );

    const productSnapshots = [];
    for (const productRef of productRefs) {
      productSnapshots.push(await transaction.get(productRef));
    }

    const productSnapshotsById = new Map(
      productSnapshots.map((snapshot) => [snapshot.id, snapshot])
    );

    const productRefsById = new Map(
      productRefs.map((ref) => [ref.id, ref])
    );

    const productStates = new Map();
    const lines = [];

    for (let index = 0; index < normalizedItems.length; index += 1) {
      const requested = normalizedItems[index];

      if (requested.isManual) {
        const reservationRef = doc(collection(db, "reservations"));
        const unitPrice = Math.max(safeNumber(requested.unitPrice), 0);
        const costPrice = Math.max(safeNumber(requested.costPrice), 0);

        lines.push({
          reservationRef,
          product: null,
          variant: null,
          requested,
          unitPrice,
          regularUnitPrice: unitPrice,
          promotionActive: false,
          promotionPrice: 0,
          promotionNote: "",
          costPrice,
          subtotal: unitPrice * requested.quantity,
        });

        continue;
      }

      const productSnap = productSnapshotsById.get(requested.productId);

      if (!productSnap?.exists()) {
        throw new Error(`El producto de la línea ${index + 1} ya no existe.`);
      }

      const product = productSnap.data();

      if (safeString(product.storeId) !== cleanStoreId) {
        throw new Error(
          `El producto "${product.name || "sin nombre"}" no pertenece a esta tienda.`
        );
      }

      let state = productStates.get(requested.productId);

      if (!state) {
        const variants =
          normalizeVariants(product);

        state = {
          productRef: productRefsById.get(requested.productId),
          product,
          variants,
          promotionVariants: [],
        };
        productStates.set(requested.productId, state);
      }

      const variantIndex = state.variants.findIndex(
        (variant) => variant.id === requested.variantId
      );

      if (variantIndex < 0) {
        throw new Error(
          `La talla ${requested.size} de "${product.name}" ya no existe.`
        );
      }

      const variant = state.variants[variantIndex];
      const effectivePromotion = getEffectiveProductPromotion(
        product
      );

      if (effectivePromotion.active) {
        throw new Error(
          `"${product.name || "Este producto"}" está en promoción. Las promociones son de venta directa y no pueden apartarse. Consulta disponibilidad por WhatsApp o en tienda.`
        );
      }

      const availableStock = Math.max(
        Math.trunc(safeNumber(variant.stock)),
        0
      );

      if (requested.quantity > availableStock) {
        throw new Error(
          `Solo hay ${availableStock} unidad(es) disponibles de "${
            product.name || "el producto"
          }" talla ${variant.size}.`
        );
      }

      state.variants = state.variants.map(
        (currentVariant, currentIndex) =>
          currentIndex === variantIndex
            ? {
                ...currentVariant,
                stock:
                  currentVariant.stock -
                  requested.quantity,
                ...(currentVariant?.printedLabels !== undefined
                  ? {
                      printedLabels: Math.min(
                        Math.max(
                          Math.trunc(
                            safeNumber(
                              currentVariant.printedLabels
                            )
                          ),
                          0
                        ),
                        Math.max(
                          currentVariant.stock -
                            requested.quantity,
                          0
                        )
                      ),
                    }
                  : {}),
              }
            : currentVariant
      );

      const reservationRef = doc(collection(db, "reservations"));

      const regularUnitPrice = Math.max(
        safeNumber(product.salePrice),
        0
      );
      const promotionActive = false;
      const promotionPrice = 0;
      const promotionNote = "";
      const unitPrice = regularUnitPrice;

      const costPrice = Math.max(
        safeNumber(product.costPrice),
        0
      );

      const subtotal =
        unitPrice * requested.quantity;

      lines.push({
        reservationRef,
        product,
        variant,
        requested,

        unitPrice,
        regularUnitPrice,
        promotionActive,
        promotionPrice,
        promotionNote,

        costPrice,
        subtotal,
      });
    }

    const totalItems = lines.reduce(
      (total, line) => total + line.requested.quantity,
      0
    );
    const subtotal = lines.reduce(
      (total, line) => total + line.subtotal,
      0
    );
    const cleanDiscount = normalizeDiscount(
      discount,
      subtotal
    );
    const total = Math.max(
      subtotal - cleanDiscount,
      0
    );

    if (requestedInitialPayment > total) {
      throw new Error(
        "El valor entregado no puede superar el total del apartado después del descuento."
      );
    }

    const amountPaid = requestedInitialPayment;
    const balanceDue = Math.max(total - amountPaid, 0);

    /*
     * Los pagos de un apartado son trazabilidad del apartado, NO movimientos
     * contables de Caja mientras el apartado siga activo. El dinero se reconoce
     * una sola vez cuando el apartado se convierte en venta.
     */
    if (
      initialDeferred.provider &&
      lines.some((line) => Boolean(line.promotionActive))
    ) {
      throw new Error(
        "Los apartados con productos en promoción no se pueden financiar con Addi ni Sistecrédito."
      );
    }

    const cleanInitialPaymentMethod =
      initialPaymentLines.length === 1
        ? initialPaymentLines[0].paymentMethod
        : initialPaymentLines.length > 1
          ? "mixto"
          : "";

    const paymentHistory = initialPaymentLines.map((line) =>
      buildPaymentEntry({
        amount: line.amount,
        paymentMethod: line.paymentMethod,
        notes: notes || "Pago inicial del apartado",
        actor,
        type: "initial",
      })
    );

    if (shouldCreateCustomer && customerRef) {
      transaction.set(customerRef, {
        storeId: cleanStoreId,
        documentNumber: customer.customerDocument,
        normalizedDocument: customer.customerDocument,
        firstName: "",
        lastName: "",
        fullName: finalCustomerName,
        phone: finalCustomerPhone,
        email: "",
        address: "",
        notes: "",
        isActive: true,
        createdByUid: actor?.uid || "",
        createdByName: actor?.name || "",
        createdByEmail: actor?.email || "",
        updatedByUid: actor?.uid || "",
        updatedByName: actor?.name || "",
        updatedByEmail: actor?.email || "",
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    }

    for (const state of productStates.values()) {
      const stock = calculateTotalStock(state.variants);

      transaction.update(state.productRef, {
        variants: state.variants,
        stock,
        totalStock: stock,
        updatedAt: serverTimestamp(),
      });
    }

    transaction.set(groupRef, {
      storeId: cleanStoreId,
      groupNumber,
      customerId: customer.customerId,
      customerName: finalCustomerName,
      customerDocument: customer.customerDocument,
      customerPhone: finalCustomerPhone,
      status: "active",
      source,
      clientVisitorId: safeString(clientVisitorId),
      clientSessionId: safeString(clientSessionId),
      reservationDays: finalReservationDays,
      totalLines: lines.length,
      totalItems,
      subtotal,
      discount: cleanDiscount,
      total,
      amountPaid,
      balanceDue,
      initialPayment: amountPaid,
      initialPaymentMethod:
        amountPaid > 0 ? cleanInitialPaymentMethod : "",
      paymentHistory,
      financingProvider: initialDeferred.provider,
      financingAmount: initialDeferred.amount,
      notes: safeString(notes),
      reservationIds: lines.map((line) => line.reservationRef.id),
      reservedAt: serverTimestamp(),
      createdAt: serverTimestamp(),
      expiresAt: Timestamp.fromDate(expiresAtDate),
      createdByUid: actor?.uid || "",
      createdByName: actor?.name || "",
      createdByEmail: actor?.email || "",
      completedAt: null,
      cancelledAt: null,
      expiredAt: null,
      saleId: null,
    });

    lines.forEach((line, index) => {
      const isManual = Boolean(line.requested.isManual);

      transaction.set(line.reservationRef, {
        storeId: cleanStoreId,
        reservationGroupId: groupRef.id,
        reservationGroupNumber: groupNumber,
        lineNumber: index + 1,

        isManual,
        manualLineId: isManual
          ? line.requested.manualLineId
          : "",

        productId: isManual
          ? ""
          : line.requested.productId,
        productName: isManual
          ? line.requested.productName
          : line.product.name || "",
        productCode: isManual
          ? line.requested.productCode || ""
          : line.product.code || "",
        productImageUrl: isManual
          ? ""
          : getProductCoverUrl(line.product),
        productThumbnailUrl: isManual
          ? ""
          : getProductCoverThumbnailUrl(line.product),
        categoryId: isManual
          ? ""
          : line.product.categoryId || "",
        categoryName: isManual
          ? "Apartado rápido"
          : line.product.categoryName || "",
        variantId: isManual
          ? ""
          : line.variant.id,
        productSize: isManual
          ? line.requested.size
          : line.variant.size,
        size: isManual
          ? line.requested.size
          : line.variant.size,
        variantBarcode: isManual
          ? ""
          : line.variant.barcode || "",

        unitPrice: line.unitPrice,
        regularUnitPrice: line.regularUnitPrice,
        isPromotion: line.promotionActive,
        promotionPrice: line.promotionPrice,
        promotionNote: line.promotionNote,

        costPrice: line.costPrice,
        quantity: line.requested.quantity,
        subtotal: line.subtotal,
        manualNote: isManual
          ? line.requested.note || ""
          : "",

        customerId: customer.customerId,
        customerName: finalCustomerName,
        customerDocument: customer.customerDocument,
        customerPhone: finalCustomerPhone,
        status: "active",
        source,
        clientVisitorId: safeString(clientVisitorId),
        clientSessionId: safeString(clientSessionId),
        reservationDays: finalReservationDays,
        reservedAt: serverTimestamp(),
        createdAt: serverTimestamp(),
        expiresAt: Timestamp.fromDate(expiresAtDate),
        notificationRead: source === "manual",
        notificationReadAt: source === "manual" ? serverTimestamp() : null,
        notificationReadByUid: source === "manual" ? actor?.uid || "" : "",
        notificationReadByName: source === "manual" ? actor?.name || "" : "",
        notificationReadByEmail: source === "manual" ? actor?.email || "" : "",
        completedAt: null,
        expiredAt: null,
        cancelledAt: null,
        saleId: null,
      });
    });

    return {
      reservationGroupId: groupRef.id,
      reservationGroupNumber: groupNumber,
      customerId: customer.customerId,
      customerName: finalCustomerName,
      customerDocument: customer.customerDocument,
      customerPhone: finalCustomerPhone,
      reservationIds: lines.map((line) => line.reservationRef.id),
      totalLines: lines.length,
      totalItems,
      subtotal,
      discount: cleanDiscount,
      total,
      amountPaid,
      balanceDue,
      reservationDays: finalReservationDays,
      expiresAt: expiresAtDate,
    };
  });
}

export async function createManualReservation(payload) {
  return createReservationCart({
    ...payload,
    source: "manual",
  });
}

export async function createReservation(payload) {
  const result = await createReservationCart({
    items: [
      {
        productId: payload.productId,
        variantId:
          safeString(payload.variantId) ||
          (safeString(payload.size || payload.productSize)
            ? "legacy-variant"
            : ""),
        size: payload.size || payload.productSize,
        quantity: payload.quantity || 1,
      },
    ],
    customerId: payload.customerId || "",
    customerName: payload.customerName,
    customerDocument: payload.customerDocument,
    customerPhone: payload.customerPhone || "",
    storeId: payload.storeId || STORE_ID,
    source: "catalog-single",
    clientVisitorId: payload.clientVisitorId || "",
    clientSessionId: payload.clientSessionId || "",
  });

  return result.reservationIds[0];
}

export async function addReservationGroupPayment({
  groupId,
  amount,
  paymentMethod = "efectivo",
  notes = "",
  actor = null,
}) {
  const cleanAmount = Math.max(safeNumber(amount), 0);
  // Los abonos aceptan también Addi o Sistecrédito (una sola financiera por apartado).
  const cleanPaymentMethod = validateFinalPaymentMethod(paymentMethod);
  const isDeferredInstallment = isDeferredPaymentMethod(cleanPaymentMethod);

  if (!groupId) throw new Error("No se encontró el apartado.");
  if (cleanAmount <= 0) {
    throw new Error("El valor del abono debe ser mayor a cero.");
  }

  return runTransaction(db, async (transaction) => {
    const groupRef = doc(db, "reservationGroups", groupId);
    const groupSnap = await transaction.get(groupRef);

    if (!groupSnap.exists()) throw new Error("El apartado no existe.");

    const group = groupSnap.data();

    if (group.status !== "active") {
      throw new Error("Solo puedes registrar abonos en apartados activos.");
    }

    const cleanStoreId = safeString(group.storeId) || STORE_ID;

    const total = Math.max(
      safeNumber(group.total, safeNumber(group.subtotal)),
      0
    );
    const amountPaid = Math.max(safeNumber(group.amountPaid), 0);
    const balanceDue = Math.max(total - amountPaid, 0);

    if (cleanAmount > balanceDue) {
      throw new Error("El abono no puede superar el saldo pendiente.");
    }

    const previousHistory = Array.isArray(group.paymentHistory)
      ? group.paymentHistory
      : [];

    if (isDeferredInstallment) {
      const currentFinancing = getDeferredSummary(previousHistory);

      if (
        currentFinancing.provider &&
        currentFinancing.provider !== cleanPaymentMethod
      ) {
        throw new Error(
          `Este apartado ya tiene una parte con ${
            DEFERRED_PROVIDER_LABELS[currentFinancing.provider]
          }. Un apartado solo puede usar una financiera.`
        );
      }

      const reservationIds = Array.isArray(group.reservationIds)
        ? group.reservationIds
        : [];

      for (const reservationId of reservationIds) {
        const reservationSnap = await transaction.get(
          doc(db, "reservations", reservationId)
        );

        if (
          reservationSnap.exists() &&
          Boolean(reservationSnap.data()?.isPromotion)
        ) {
          throw new Error(
            "Los apartados con productos en promoción no se pueden financiar con Addi ni Sistecrédito."
          );
        }
      }
    }

    const nextPaid = amountPaid + cleanAmount;
    const nextBalance = Math.max(total - nextPaid, 0);
    const payment = buildPaymentEntry({
      amount: cleanAmount,
      paymentMethod: cleanPaymentMethod,
      notes,
      actor,
      type: "installment",
    });

    const nextFinancing = getDeferredSummary([
      ...previousHistory,
      payment,
    ]);

    transaction.update(groupRef, {
      amountPaid: nextPaid,
      balanceDue: nextBalance,
      paymentHistory: arrayUnion(payment),
      financingProvider: nextFinancing.provider,
      financingAmount: nextFinancing.amount,
      updatedAt: serverTimestamp(),
    });

    return {
      amountPaid: nextPaid,
      balanceDue: nextBalance,
      payment,
      cashSessionId: "",
    };
  });
}

export async function updateReservationGroup({
  groupId,
  items = [],
  customerId = "",
  customerName,
  customerDocument,
  customerPhone = "",
  reservationDays,
  discount = 0,
  notes = "",
  actor = null,
}) {
  const cleanGroupId = safeString(groupId);

  if (!cleanGroupId) {
    throw new Error("No se encontró el apartado.");
  }

  const normalizedItems = normalizeCartItems(items);

  return runTransaction(db, async (transaction) => {
    const groupRef = doc(
      db,
      "reservationGroups",
      cleanGroupId
    );
    const groupSnap = await transaction.get(groupRef);

    if (!groupSnap.exists()) {
      throw new Error("El apartado no existe.");
    }

    const group = groupSnap.data();

    if (group.status !== "active") {
      throw new Error(
        "Solo puedes editar apartados activos."
      );
    }

    const cleanStoreId =
      safeString(group.storeId) || STORE_ID;

    const customer = validateCustomer({
      customerId,
      customerName,
      customerDocument,
      customerPhone,
      storeId: cleanStoreId,
    });

    const oldReservationIds = Array.isArray(
      group.reservationIds
    )
      ? group.reservationIds.map(safeString).filter(Boolean)
      : [];

    if (oldReservationIds.length === 0) {
      throw new Error(
        "Este apartado no tiene líneas editables."
      );
    }

    const oldRefs = oldReservationIds.map(
      (id) => doc(db, "reservations", id)
    );

    const oldSnapshots = [];
    for (const ref of oldRefs) {
      oldSnapshots.push(await transaction.get(ref));
    }

    const oldLines = oldSnapshots
      .filter((snapshot) => snapshot.exists())
      .map((snapshot) => ({
        id: snapshot.id,
        ref: snapshot.ref,
        ...snapshot.data(),
      }));

    const allProductIds = [
      ...new Set([
        ...oldLines
          .map((line) => safeString(line.productId))
          .filter(Boolean),
        ...normalizedItems
          .map((item) => item.productId)
          .filter(Boolean),
      ]),
    ];

    const productRefs = allProductIds.map(
      (id) => doc(db, "products", id)
    );

    const productSnapshots = [];
    for (const ref of productRefs) {
      productSnapshots.push(await transaction.get(ref));
    }

    const customerRef = doc(
      db,
      "customers",
      customer.customerId
    );
    const customerSnapshot =
      await transaction.get(customerRef);

    const states = new Map();

    productSnapshots.forEach((snapshot, index) => {
      if (!snapshot.exists()) {
        throw new Error(
          "Uno de los productos del apartado ya no existe."
        );
      }

      const product = snapshot.data();

      if (safeString(product.storeId) !== cleanStoreId) {
        throw new Error(
          `El producto "${product.name || "sin nombre"}" no pertenece a esta tienda.`
        );
      }

      const variants = normalizeVariants(product);

      states.set(snapshot.id, {
        ref: productRefs[index],
        product,
        variants,
        promotionVariants:
          normalizePromotionVariants(
            product,
            variants
          ),
        effectivePromotion: getEffectiveProductPromotion(
          product
        ),
      });
    });

    /*
     * Restauramos el stock del apartado actual en memoria.
     * Nada se escribe todavía. Luego aplicamos la nueva composición
     * y Firestore confirma todo de forma atómica.
     */
    oldLines.forEach((line) => {
      if (line.status !== "active") {
        throw new Error(
          "Una de las líneas del apartado ya no está activa."
        );
      }

      if (Boolean(line.isManual)) {
        return;
      }

      const state = states.get(
        safeString(line.productId)
      );

      if (!state) {
        throw new Error(
          "No se pudo reconstruir el inventario anterior."
        );
      }

      const variantId =
        safeString(line.variantId) ||
        "legacy-variant";

      const variantIndex =
        state.variants.findIndex(
          (variant) =>
            variant.id === variantId
        );

      if (variantIndex < 0) {
        throw new Error(
          `La talla ${normalizeSize(
            line.productSize || line.size
          )} ya no existe.`
        );
      }

      const quantity = Math.max(
        Math.trunc(safeNumber(line.quantity, 1)),
        1
      );

      const previousVariant =
        state.variants[variantIndex];
      const previousStock = Math.max(
        Math.trunc(
          safeNumber(previousVariant.stock)
        ),
        0
      );
      const previousPrinted =
        previousVariant?.printedLabels !== undefined
          ? Math.max(
              Math.trunc(
                safeNumber(
                  previousVariant.printedLabels
                )
              ),
              0
            )
          : null;
      const wasFullyPrinted =
        previousPrinted !== null &&
        previousStock > 0 &&
        previousPrinted >= previousStock;

      const restoredVariant = {
        ...previousVariant,
        stock:
          previousStock +
          quantity,
        ...(previousPrinted !== null &&
        wasFullyPrinted
          ? {
              printedLabels:
                previousPrinted +
                quantity,
            }
          : {}),
      };

      state.variants =
        state.variants.map(
          (variant, index) =>
            index === variantIndex
              ? restoredVariant
              : variant
        );

      if (
        Boolean(line.isPromotion) &&
        Boolean(state.product?.isPromotion) &&
        safeNumber(state.product?.promotionPrice) > 0
      ) {
        const promotionIndex =
          state.promotionVariants.findIndex(
            (item) =>
              item.variantId === restoredVariant.id ||
              normalizeSize(item.size) ===
                normalizeSize(restoredVariant.size)
          );

        if (promotionIndex >= 0) {
          state.promotionVariants =
            state.promotionVariants.map(
              (item, index) =>
                index === promotionIndex
                  ? {
                      ...item,
                      quantity:
                        item.quantity + quantity,
                    }
                  : item
            );
        } else {
          state.promotionVariants = [
            ...state.promotionVariants,
            {
              variantId: restoredVariant.id,
              size: restoredVariant.size,
              quantity,
            },
          ];
        }
      }
    });

    const oldLinesByKey = new Map();
    const oldManualLinesById = new Map();

    oldLines.forEach((line) => {
      if (Boolean(line.isManual)) {
        const manualKey =
          safeString(line.manualLineId) ||
          safeString(line.id);

        if (manualKey) {
          oldManualLinesById.set(manualKey, line);
        }

        return;
      }

      const key = [
        safeString(line.productId),
        safeString(line.variantId) || "legacy-variant",
      ].join("__");

      if (!oldLinesByKey.has(key)) {
        oldLinesByKey.set(key, []);
      }

      oldLinesByKey.get(key).push(line);
    });

    const resolvedLines = [];

    for (
      let index = 0;
      index < normalizedItems.length;
      index += 1
    ) {
      const requested = normalizedItems[index];

      if (requested.isManual) {
        const previousLine =
          oldManualLinesById.get(
            safeString(requested.manualLineId)
          ) || null;

        const reservationRef =
          previousLine?.ref ||
          doc(collection(db, "reservations"));

        const unitPrice = Math.max(
          safeNumber(requested.unitPrice),
          0
        );
        const costPrice = Math.max(
          safeNumber(requested.costPrice),
          0
        );

        resolvedLines.push({
          reservationRef,
          previousLine,
          product: null,
          variant: null,
          requested,
          unitPrice,
          regularUnitPrice: unitPrice,
          isPromotion: false,
          promotionPrice: 0,
          promotionNote: "",
          costPrice,
          subtotal:
            unitPrice * requested.quantity,
        });

        continue;
      }

      const state = states.get(requested.productId);

      if (!state) {
        throw new Error(
          `El producto de la línea ${index + 1} no existe.`
        );
      }

      const variantIndex =
        state.variants.findIndex(
          (variant) =>
            variant.id === requested.variantId
        );

      if (variantIndex < 0) {
        throw new Error(
          `La talla ${requested.size} de "${state.product.name}" ya no existe.`
        );
      }

      const variant = state.variants[variantIndex];

      const key = [
        safeString(requested.productId),
        safeString(requested.variantId) || "legacy-variant",
      ].join("__");

      const oldCandidates = oldLinesByKey.get(key) || [];
      const previousLine = oldCandidates.shift() || null;
      const previousQuantity = previousLine
        ? Math.max(Math.trunc(safeNumber(previousLine.quantity, 1)), 1)
        : 0;

      /*
       * Las promociones no admiten nuevos apartados. Si esta línea ya existía
       * antes de activar la campaña, puede conservarse o reducirse, pero no
       * aumentarse. Su precio histórico nunca se recalcula.
       */
      if (
        state.effectivePromotion?.active &&
        (!previousLine || requested.quantity > previousQuantity)
      ) {
        throw new Error(
          `"${state.product.name || "Este producto"}" está en promoción. No puedes agregar ni aumentar unidades promocionales dentro de un apartado.`
        );
      }

      const availableStock = Math.max(
        Math.trunc(safeNumber(variant.stock)),
        0
      );

      if (requested.quantity > availableStock) {
        throw new Error(
          `Solo hay ${availableStock} unidad(es) disponibles de "${
            state.product.name || "el producto"
          }" talla ${variant.size}.`
        );
      }

      state.variants = state.variants.map(
        (currentVariant, currentIndex) =>
          currentIndex === variantIndex
            ? {
                ...currentVariant,
                stock:
                  currentVariant.stock -
                  requested.quantity,
                ...(currentVariant?.printedLabels !== undefined
                  ? {
                      printedLabels: Math.min(
                        Math.max(
                          Math.trunc(
                            safeNumber(
                              currentVariant.printedLabels
                            )
                          ),
                          0
                        ),
                        Math.max(
                          currentVariant.stock -
                            requested.quantity,
                          0
                        )
                      ),
                    }
                  : {}),
              }
            : currentVariant
      );

      const isPromotion = previousLine
        ? Boolean(previousLine.isPromotion)
        : false;

      const regularUnitPrice = Math.max(
        safeNumber(
          previousLine?.regularUnitPrice,
          state.product.salePrice
        ),
        0
      );

      const promotionPrice = previousLine && isPromotion
        ? Math.max(
            safeNumber(
              previousLine.promotionPrice,
              previousLine.unitPrice
            ),
            0
          )
        : 0;

      const promotionNote = previousLine && isPromotion
        ? safeString(previousLine.promotionNote)
        : "";

      const unitPrice = previousLine
        ? Math.max(
            safeNumber(previousLine.unitPrice, regularUnitPrice),
            0
          )
        : regularUnitPrice;

      const costPrice = Math.max(
        safeNumber(
          previousLine?.costPrice,
          state.product.costPrice
        ),
        0
      );

      const reservationRef =
        previousLine?.ref ||
        doc(collection(db, "reservations"));

      resolvedLines.push({
        reservationRef,
        previousLine,
        product: state.product,
        variant,
        requested,
        unitPrice,
        regularUnitPrice,
        isPromotion,
        promotionPrice,
        promotionNote,
        costPrice,
        subtotal:
          unitPrice * requested.quantity,
      });
    }

    if (
      getDeferredSummary(group.paymentHistory).provider &&
      resolvedLines.some((line) => Boolean(line.isPromotion))
    ) {
      throw new Error(
        "Este apartado tiene una parte con Addi o Sistecrédito y no puede incluir productos en promoción."
      );
    }

    const totalItems = resolvedLines.reduce(
      (sum, line) =>
        sum + line.requested.quantity,
      0
    );

    const subtotal = resolvedLines.reduce(
      (sum, line) => sum + line.subtotal,
      0
    );

    const cleanDiscount =
      normalizeDiscount(discount, subtotal);

    const total = Math.max(
      subtotal - cleanDiscount,
      0
    );

    const amountPaid = Math.max(
      safeNumber(group.amountPaid),
      0
    );

    if (total < amountPaid) {
      throw new Error(
        `El nuevo total (${total.toLocaleString(
          "es-CO"
        )}) no puede quedar por debajo de lo ya pagado (${amountPaid.toLocaleString(
          "es-CO"
        )}).`
      );
    }

    const finalReservationDays =
      normalizeDays(
        reservationDays,
        group.reservationDays ||
          DEFAULT_RESERVATION_DAYS
      );

    const expiresAtDate = new Date(
      Date.now() +
        finalReservationDays *
          24 *
          60 *
          60 *
          1000
    );

    let finalCustomerName =
      customer.customerName;
    let finalCustomerPhone =
      customer.customerPhone;

    if (customerSnapshot.exists()) {
      const existingCustomer =
        customerSnapshot.data();

      if (
        safeString(existingCustomer.storeId) !==
        cleanStoreId
      ) {
        throw new Error(
          "El cliente encontrado no pertenece a esta tienda."
        );
      }

      finalCustomerName =
        safeString(existingCustomer.fullName) ||
        finalCustomerName;

      finalCustomerPhone =
        normalizeCustomerPhone(existingCustomer.phone) ||
        finalCustomerPhone;
    } else {
      if (!finalCustomerName) {
        throw new Error(
          "Completa el nombre del cliente."
        );
      }

      transaction.set(customerRef, {
        storeId: cleanStoreId,
        documentNumber: customer.customerDocument,
        normalizedDocument: customer.customerDocument,
        firstName: "",
        lastName: "",
        fullName: finalCustomerName,
        phone: finalCustomerPhone,
        email: "",
        address: "",
        notes: "",
        isActive: true,
        createdByUid: actor?.uid || "",
        createdByName: actor?.name || "",
        createdByEmail: actor?.email || "",
        updatedByUid: actor?.uid || "",
        updatedByName: actor?.name || "",
        updatedByEmail: actor?.email || "",
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    }

    for (const state of states.values()) {
      const stock = calculateTotalStock(state.variants);

      transaction.update(state.ref, {
        variants: state.variants,
        stock,
        totalStock: stock,
        updatedAt: serverTimestamp(),
      });
    }

    const reusedIds = new Set(
      resolvedLines
        .filter((line) => Boolean(line.previousLine))
        .map((line) => line.previousLine.id)
    );

    oldLines.forEach((line) => {
      if (!reusedIds.has(line.id)) {
        transaction.delete(line.ref);
      }
    });

    resolvedLines.forEach((line, index) => {
      const isManual = Boolean(line.requested.isManual);

      transaction.set(
        line.reservationRef,
        {
          storeId: cleanStoreId,
          reservationGroupId: cleanGroupId,
          reservationGroupNumber:
            group.groupNumber || "",
          lineNumber: index + 1,

          isManual,
          manualLineId: isManual
            ? line.requested.manualLineId
            : "",

          productId: isManual
            ? ""
            : line.requested.productId,
          productName: isManual
            ? line.requested.productName
            : line.product.name || "",
          productCode: isManual
            ? line.requested.productCode || ""
            : line.product.code || "",
          productImageUrl: isManual
            ? ""
            : getProductCoverUrl(line.product),
          productThumbnailUrl: isManual
            ? ""
            : getProductCoverThumbnailUrl(line.product),
          categoryId: isManual
            ? ""
            : line.product.categoryId || "",
          categoryName: isManual
            ? "Apartado rápido"
            : line.product.categoryName || "",
          variantId: isManual
            ? ""
            : line.variant.id,
          productSize: isManual
            ? line.requested.size
            : line.variant.size,
          size: isManual
            ? line.requested.size
            : line.variant.size,
          variantBarcode: isManual
            ? ""
            : line.variant.barcode || "",

          unitPrice: line.unitPrice,
          regularUnitPrice:
            line.regularUnitPrice,
          isPromotion: line.isPromotion,
          promotionPrice:
            line.promotionPrice,
          promotionNote:
            line.promotionNote,
          costPrice: line.costPrice,
          quantity: line.requested.quantity,
          subtotal: line.subtotal,
          manualNote: isManual
            ? line.requested.note || ""
            : "",

          customerId: customer.customerId,
          customerName:
            finalCustomerName,
          customerDocument:
            customer.customerDocument,
          customerPhone:
            finalCustomerPhone,
          status: "active",
          source:
            group.source || "manual",
          clientVisitorId:
            safeString(group.clientVisitorId),
          clientSessionId:
            safeString(group.clientSessionId),
          reservationDays:
            finalReservationDays,
          expiresAt:
            Timestamp.fromDate(expiresAtDate),
          updatedAt: serverTimestamp(),
          updatedByUid: actor?.uid || "",
          updatedByName: actor?.name || "",
          updatedByEmail: actor?.email || "",
          ...(line.previousLine
            ? {}
            : {
                reservedAt: serverTimestamp(),
                createdAt: serverTimestamp(),
                notificationRead: true,
                notificationReadAt:
                  serverTimestamp(),
                notificationReadByUid:
                  actor?.uid || "",
                notificationReadByName:
                  actor?.name || "",
                notificationReadByEmail:
                  actor?.email || "",
                completedAt: null,
                expiredAt: null,
                cancelledAt: null,
                saleId: null,
              }),
        },
        { merge: true }
      );
    });

    const reservationIds =
      resolvedLines.map(
        (line) => line.reservationRef.id
      );

    transaction.update(groupRef, {
      customerId: customer.customerId,
      customerName: finalCustomerName,
      customerDocument:
        customer.customerDocument,
      customerPhone: finalCustomerPhone,
      reservationDays:
        finalReservationDays,
      totalLines: resolvedLines.length,
      totalItems,
      subtotal,
      discount: cleanDiscount,
      total,
      balanceDue:
        Math.max(total - amountPaid, 0),
      notes: safeString(notes),
      reservationIds,
      expiresAt:
        Timestamp.fromDate(expiresAtDate),
      updatedAt: serverTimestamp(),
      updatedByUid: actor?.uid || "",
      updatedByName: actor?.name || "",
      updatedByEmail: actor?.email || "",
    });

    return {
      reservationGroupId: cleanGroupId,
      reservationGroupNumber:
        group.groupNumber || "",
      reservationIds,
      subtotal,
      discount: cleanDiscount,
      total,
      amountPaid,
      balanceDue:
        Math.max(total - amountPaid, 0),
      totalItems,
      totalLines: resolvedLines.length,
      reservationDays:
        finalReservationDays,
      expiresAt: expiresAtDate,
    };
  });
}

export async function getReservationById(reservationId) {
  const snapshot = await getDoc(doc(db, "reservations", reservationId));

  if (!snapshot.exists()) return null;

  return { id: snapshot.id, ...snapshot.data() };
}

export async function getReservationGroupById(groupId) {
  const snapshot = await getDoc(doc(db, "reservationGroups", groupId));

  if (!snapshot.exists()) return null;

  return { id: snapshot.id, ...snapshot.data() };
}

export async function completeReservationGroupSale({
  groupId,
  paymentMethod = "efectivo",
  notes = "",
  seller = null,
}) {
  if (!groupId) throw new Error("No se encontró el apartado.");

  const cleanFinalPaymentMethod = validateFinalPaymentMethod(paymentMethod);

  return runTransaction(db, async (transaction) => {
    const groupRef = doc(db, "reservationGroups", groupId);
    const groupSnap = await transaction.get(groupRef);

    if (!groupSnap.exists()) throw new Error("El apartado no existe.");

    const group = groupSnap.data();

    if (group.status !== "active") {
      throw new Error("Este apartado ya no está activo.");
    }

    // Un apartado vencido sigue activo hasta que el admin decida liberarlo,
    // así que todavía se puede vender.

    const cleanStoreId = safeString(group.storeId) || STORE_ID;
    const cleanCustomerDocument = normalizeCustomerDocument(
      group.customerDocument
    );
    const resolvedCustomerId = cleanCustomerDocument
      ? getCustomerDocumentId(cleanCustomerDocument, cleanStoreId)
      : safeString(group.customerId);
    const customerRef = resolvedCustomerId
      ? doc(db, "customers", resolvedCustomerId)
      : null;
    const customerSnapshot = customerRef
      ? await transaction.get(customerRef)
      : null;

    const reservationIds = Array.isArray(group.reservationIds)
      ? group.reservationIds
      : [];

    if (reservationIds.length === 0) {
      throw new Error("El apartado no contiene productos.");
    }

    const refs = reservationIds.map((id) => doc(db, "reservations", id));
    const snapshots = [];

    for (const ref of refs) {
      snapshots.push(await transaction.get(ref));
    }

    const cash = await getOpenCashSessionForToday(transaction, cleanStoreId);
    const saleCounter = await getNextSaleNumber(transaction, cleanStoreId);

    const items = snapshots.map((snapshot, index) => {
      if (!snapshot.exists()) {
        throw new Error(`No se encontró la línea ${index + 1}.`);
      }

      const reservation = snapshot.data();

      if (reservation.status !== "active") {
        throw new Error(`La línea ${index + 1} ya no está activa.`);
      }

      const quantity = Math.max(
        Math.trunc(safeNumber(reservation.quantity, 1)),
        1
      );
      const unitPrice = Math.max(safeNumber(reservation.unitPrice), 0);
      const costPrice = Math.max(safeNumber(reservation.costPrice), 0);
      const lineSubtotal = unitPrice * quantity;
      const lineTotalCost = costPrice * quantity;

      return {
        lineId: `line-${index + 1}`,
        reservationId: snapshot.id,
        inventoryTracked: !Boolean(reservation.isManual),
        isManual: Boolean(reservation.isManual),
        manualLineId: safeString(reservation.manualLineId),
        productId: reservation.productId || "",
        productName: reservation.productName || "",
        productCode: reservation.productCode || "",
        variantId: reservation.variantId || "legacy-variant",
        size:
          reservation.productSize ||
          reservation.size ||
          "Talla única",
        categoryId: reservation.categoryId || "",
        categoryName: reservation.categoryName || "",
        imageUrl: reservation.productImageUrl || "",
        quantity,
        unitPrice,
        regularUnitPrice: Math.max(
          safeNumber(reservation.regularUnitPrice, unitPrice),
          0
        ),
        isPromotion: Boolean(reservation.isPromotion),
        promotionPrice: Math.max(safeNumber(reservation.promotionPrice), 0),
        promotionPercentage:
          Math.max(
            safeNumber(reservation.promotionPercentage),
            0
          ) ||
          (
            Math.max(
              safeNumber(
                reservation.regularUnitPrice,
                unitPrice
              ),
              0
            ) > 0 &&
            unitPrice <
              Math.max(
                safeNumber(
                  reservation.regularUnitPrice,
                  unitPrice
                ),
                0
              )
              ? Math.round(
                  (1 -
                    unitPrice /
                      Math.max(
                        safeNumber(
                          reservation.regularUnitPrice,
                          unitPrice
                        ),
                        0
                      )) *
                    10000
                ) / 100
              : 0
          ),
        promotionNote: safeString(reservation.promotionNote),
        manualNote: safeString(reservation.manualNote),
        regularSubtotal:
          Math.max(
            safeNumber(
              reservation.regularUnitPrice,
              unitPrice
            ),
            0
          ) * quantity,
        promotionDiscount:
          Math.max(
            Math.max(
              safeNumber(
                reservation.regularUnitPrice,
                unitPrice
              ),
              0
            ) *
              quantity -
              lineSubtotal,
            0
          ),
        costPrice,
        subtotal: lineSubtotal,
        totalCost: lineTotalCost,
        profit: lineSubtotal - lineTotalCost,
      };
    });

    const subtotal = items.reduce((sum, item) => sum + item.subtotal, 0);
    const regularSubtotal = items.reduce(
      (sum, item) =>
        sum +
        Math.max(
          safeNumber(
            item.regularSubtotal,
            item.subtotal
          ),
          0
        ),
      0
    );
    const promotionDiscount = items.reduce(
      (sum, item) =>
        sum +
        Math.max(
          safeNumber(item.promotionDiscount),
          0
        ),
      0
    );
    const promotionUnits = items.reduce(
      (sum, item) =>
        sum +
        (item.isPromotion
          ? Math.max(
              Math.trunc(
                safeNumber(item.quantity)
              ),
              0
            )
          : 0),
      0
    );
    const promotionLineCount = items.filter(
      (item) => item.isPromotion
    ).length;

    const discount = Math.min(
      Math.max(safeNumber(group.discount), 0),
      subtotal
    );
    const manualDiscount = discount;
    const totalDiscount =
      promotionDiscount + manualDiscount;
    const hasPromotion =
      promotionDiscount > 0 ||
      promotionUnits > 0;
    const total = Math.max(subtotal - manualDiscount, 0);
    const totalCost = items.reduce((sum, item) => sum + item.totalCost, 0);
    const amountPaid = Math.max(safeNumber(group.amountPaid), 0);

    if (amountPaid > total) {
      throw new Error(
        "El apartado tiene pagos superiores al total actual. Edita el apartado antes de finalizar la venta."
      );
    }

    const finalPayment = Math.max(total - amountPaid, 0);
    const totalPaid = amountPaid + finalPayment;

    if (
      hasPromotion &&
      isDeferredPaymentMethod(
        cleanFinalPaymentMethod
      )
    ) {
      throw new Error(
        "Los productos en promoción no pueden finalizarse con Addi ni Sistecrédito. Selecciona un método de pago inmediato."
      );
    }

    const previousPaymentHistory = Array.isArray(group.paymentHistory)
      ? group.paymentHistory.filter((entry) => safeNumber(entry?.amount) > 0)
      : [];

    const finalPaymentEntry =
      finalPayment > 0
        ? buildPaymentEntry({
            amount: finalPayment,
            paymentMethod: cleanFinalPaymentMethod,
            notes: notes || "Pago final de la venta",
            actor: seller,
            type: "final",
            cashSessionId: isDeferredPaymentMethod(cleanFinalPaymentMethod)
              ? ""
              : cash.sessionId,
            businessDate: isDeferredPaymentMethod(cleanFinalPaymentMethod)
              ? ""
              : cash.businessDate,
          })
        : null;

    const fullPaymentHistory = finalPaymentEntry
      ? [...previousPaymentHistory, finalPaymentEntry]
      : [...previousPaymentHistory];

    const payments = groupPaymentEntries(fullPaymentHistory);
    const deferredPayments = payments.filter((payment) =>
      isDeferredPaymentMethod(payment.method)
    );

    if (deferredPayments.length > 1) {
      throw new Error(
        "Un apartado no puede finalizarse mezclando Addi y Sistecrédito en la misma venta."
      );
    }

    const deferredProvider = deferredPayments[0]?.method || "";
    const deferredAmount = deferredPayments[0]?.amount || 0;
    const paymentMethodForSale =
      payments.length === 1 ? payments[0].method : "mixto";

    const cashRecognizedEntries = [];

    previousPaymentHistory.forEach((entry) => {
      const method = safeString(entry?.paymentMethod) || "otro";
      const amount = Math.max(safeNumber(entry?.amount), 0);

      /*
       * Todos los abonos previos se reconocen AHORA, al finalizar la venta.
       * Incluso registros legacy con cashSessionId se incluyen porque Caja
       * ignora los antiguos movimientos sourceType=reservation_payment.
       */
      if (
        amount > 0 &&
        !isDeferredPaymentMethod(method)
      ) {
        cashRecognizedEntries.push({ method, amount });
      }
    });

    if (
      finalPaymentEntry &&
      !isDeferredPaymentMethod(finalPaymentEntry.paymentMethod)
    ) {
      cashRecognizedEntries.push({
        method: finalPaymentEntry.paymentMethod,
        amount: finalPaymentEntry.amount,
      });
    }

    const cashRecognizedPayments = groupPaymentEntries(
      cashRecognizedEntries.map((entry) => ({
        paymentMethod: entry.method,
        amount: entry.amount,
      }))
    );

    const cashAmount = payments.reduce(
      (sum, payment) =>
        payment.method === "efectivo" ? sum + payment.amount : sum,
      0
    );

    const saleRef = doc(collection(db, "sales"));

    if (customerRef && !customerSnapshot?.exists()) {
      const customerName = safeString(group.customerName);

      if (customerName) {
        transaction.set(customerRef, {
          storeId: cleanStoreId,
          documentNumber: cleanCustomerDocument,
          normalizedDocument: cleanCustomerDocument,
          firstName: "",
          lastName: "",
          fullName: customerName,
          phone: normalizeCustomerPhone(group.customerPhone),
          email: "",
          address: "",
          notes: "",
          isActive: true,
          createdByUid: seller?.uid || "",
          createdByName: seller?.name || "",
          createdByEmail: seller?.email || "",
          updatedByUid: seller?.uid || "",
          updatedByName: seller?.name || "",
          updatedByEmail: seller?.email || "",
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      }
    }

    transaction.set(
      saleCounter.counterRef,
      {
        storeId: cleanStoreId,
        lastNumber: saleCounter.number,
        updatedAt: serverTimestamp(),
      },
      { merge: true }
    );

    const salePayload = {
      storeId: cleanStoreId,
      saleNumber: saleCounter.saleNumber,
      receiptNumber: saleCounter.saleNumber,
      items,
      totalItems: items.reduce((sum, item) => sum + item.quantity, 0),
      uniqueItems: items.length,

      regularSubtotal,
      promotionDiscount,
      promotionSubtotal: subtotal,
      manualDiscount,
      totalDiscount,
      hasPromotion,
      promotionUnits,
      promotionLineCount,

      subtotal,
      total,
      totalCost,
      profit: total - totalCost,
      discount: manualDiscount,
      amountPaidBeforeSale: amountPaid,
      finalPayment,
      totalPaid,
      balanceDue: 0,
      customerId: resolvedCustomerId || group.customerId || "",
      customerName: group.customerName || "",
      customerDocument: cleanCustomerDocument,
      customerPhone: normalizeCustomerPhone(group.customerPhone),
      customerEmail: "",
      paymentMethod: paymentMethodForSale,
      payments,
      cashRecognizedPayments,
      // Los abonos del apartado se difieren contablemente hasta esta venta.
      reservationPaymentsRecordedInCash: false,
      reservationPaymentsRecognizedOnSale: true,
      cashAmount,
      amountReceived: total,
      change: 0,
      paymentStatus: deferredProvider ? "pending_settlement" : "paid",
      settlementProvider: deferredProvider,
      settlementStatus: deferredProvider ? "pending" : "",
      settlementExpectedAmount: deferredAmount,
      settlementSettledAmount: 0,
      settlementSettledAt: null,
      settlementReference: "",
      settlementNotes: "",
      settlementDestination: deferredProvider ? "transferencia" : "",
      settlementCashSessionId: "",
      settlementSettledByUid: "",
      settlementSettledByName: "",
      settlementSettledByEmail: "",
      recognizedAt: deferredProvider ? null : serverTimestamp(),
      recognizedBusinessDate: deferredProvider ? "" : cash.businessDate,
      notes: safeString(notes),
      source: "reservation",
      reservationGroupId: groupId,
      reservationGroupNumber: group.groupNumber || "",
      cashSessionId: cash.sessionId,
      sellerUid: seller?.uid || "",
      sellerName: seller?.name || "",
      sellerEmail: seller?.email || "",
      receiptPrinted: false,
      receiptPrintCount: 0,
      lastReceiptPrintedAt: null,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    };

    if (deferredProvider === "addi") {
      Object.assign(salePayload, {
        addiStatus: "pending",
        addiExpectedAmount: deferredAmount,
        addiSettledAmount: 0,
        addiSettledAt: null,
        addiReference: "",
        addiNotes: "",
      });
    } else {
      Object.assign(salePayload, {
        addiStatus: "",
        addiExpectedAmount: 0,
        addiSettledAmount: 0,
        addiSettledAt: null,
        addiReference: "",
        addiNotes: "",
      });
    }

    if (deferredProvider === "sistecredito") {
      Object.assign(salePayload, {
        sistecreditoStatus: "pending",
        sistecreditoExpectedAmount: deferredAmount,
        sistecreditoSettledAmount: 0,
        sistecreditoSettledAt: null,
        sistecreditoReference: "",
        sistecreditoNotes: "",
      });
    }

    transaction.set(saleRef, salePayload);

    transaction.update(groupRef, {
      status: "completed",
      customerId: resolvedCustomerId || group.customerId || "",
      completedAt: serverTimestamp(),
      saleId: saleRef.id,
      saleNumber: saleCounter.saleNumber,
      amountPaid: totalPaid,
      balanceDue: 0,
      finalPayment,
      finalPaymentMethod: cleanFinalPaymentMethod,
      ...(finalPaymentEntry
        ? { paymentHistory: arrayUnion(finalPaymentEntry) }
        : {}),
      completedByUid: seller?.uid || "",
      completedByName: seller?.name || "",
      completedByEmail: seller?.email || "",
      updatedAt: serverTimestamp(),
    });

    refs.forEach((ref) => {
      transaction.update(ref, {
        status: "completed",
        completedAt: serverTimestamp(),
        saleId: saleRef.id,
        saleNumber: saleCounter.saleNumber,
        paymentMethod: cleanFinalPaymentMethod,
        notes: safeString(notes),
        notificationRead: true,
        notificationReadAt: serverTimestamp(),
      });
    });

    transaction.update(cash.sessionRef, {
      lastActivityByUid: seller?.uid || "",
      lastActivityByName: seller?.name || "",
      lastActivityByEmail: seller?.email || "",
      updatedAt: serverTimestamp(),
    });

    return saleRef.id;
  });
}

export async function completeReservationSale({
  reservationId,
  paymentMethod = "efectivo",
  notes = "",
  seller = null,
}) {
  const reservation = await getReservationById(reservationId);

  if (!reservation) throw new Error("El apartado no existe.");

  if (!reservation.reservationGroupId) {
    throw new Error(
      "Este apartado antiguo debe migrarse antes de venderlo."
    );
  }

  return completeReservationGroupSale({
    groupId: reservation.reservationGroupId,
    paymentMethod,
    notes,
    seller,
  });
}

export async function markReservationsAsRead({
  reservationIds = [],
  storeId = STORE_ID,
  actor = null,
} = {}) {
  const cleanIds = reservationIds.map(safeString).filter(Boolean);
  const batch = writeBatch(db);
  let count = 0;

  if (cleanIds.length > 0) {
    cleanIds.forEach((reservationId) => {
      batch.update(doc(db, "reservations", reservationId), {
        notificationRead: true,
        notificationReadAt: serverTimestamp(),
        notificationReadByUid: actor?.uid || "",
        notificationReadByName: actor?.name || "",
        notificationReadByEmail: actor?.email || "",
      });
      count += 1;
    });
  } else {
    const q = query(
      collection(db, "reservations"),
      where("storeId", "==", storeId),
      where("status", "==", "active")
    );

    const snapshot = await getDocs(q);

    snapshot.docs.forEach((item) => {
      if (item.data().notificationRead === true) return;

      batch.update(item.ref, {
        notificationRead: true,
        notificationReadAt: serverTimestamp(),
        notificationReadByUid: actor?.uid || "",
        notificationReadByName: actor?.name || "",
        notificationReadByEmail: actor?.email || "",
      });
      count += 1;
    });
  }

  if (count === 0) return 0;

  await batch.commit();
  return count;
}

async function closeReservationGroup({
  groupId,
  nextStatus,
  statusDateField,
  actor = null,
  hardDelete = false,
}) {
  if (!groupId) throw new Error("No se encontró el apartado.");

  return runTransaction(db, async (transaction) => {
    const groupRef = doc(db, "reservationGroups", groupId);
    const groupSnap = await transaction.get(groupRef);

    if (!groupSnap.exists()) throw new Error("El apartado no existe.");

    const group = groupSnap.data();

    if (group.status !== "active") {
      if (nextStatus === "expired") return 0;
      throw new Error("Solo se pueden liberar apartados activos.");
    }

    const reservationIds = Array.isArray(group.reservationIds)
      ? group.reservationIds
      : [];

    const reservationRefs = reservationIds.map((id) =>
      doc(db, "reservations", id)
    );

    const reservationSnapshots = [];

    for (const ref of reservationRefs) {
      reservationSnapshots.push(await transaction.get(ref));
    }

    const productIds = [
      ...new Set(
        reservationSnapshots
          .filter((snapshot) => snapshot.exists())
          .map((snapshot) => snapshot.data().productId)
          .filter(Boolean)
      ),
    ];

    const productRefs = productIds.map((id) => doc(db, "products", id));
    const productSnapshots = [];

    for (const ref of productRefs) {
      productSnapshots.push(await transaction.get(ref));
    }

    const states = new Map();

    productSnapshots.forEach((snapshot, index) => {
      if (!snapshot.exists()) return;

      const product = snapshot.data();
      const variants =
        normalizeVariants(product);

      states.set(snapshot.id, {
        ref: productRefs[index],
        product,
        variants,
        promotionVariants:
          normalizePromotionVariants(
            product,
            variants
          ),
      });
    });

    reservationSnapshots.forEach((snapshot) => {
      if (!snapshot.exists() || snapshot.data().status !== "active") return;

      const reservation = snapshot.data();

      if (Boolean(reservation.isManual)) {
        return;
      }

      const state = states.get(reservation.productId);

      if (!state) return;

      const variantIndex = state.variants.findIndex(
        (variant) =>
          variant.id ===
          (safeString(reservation.variantId) || "legacy-variant")
      );

      if (variantIndex < 0) return;

      const quantity = Math.max(
        Math.trunc(safeNumber(reservation.quantity, 1)),
        1
      );

      state.variants = state.variants.map((variant, index) =>
        index === variantIndex
          ? (() => {
              const previousStock =
                Math.max(
                  Math.trunc(
                    safeNumber(
                      variant.stock
                    )
                  ),
                  0
                );
              const previousPrinted =
                variant?.printedLabels !== undefined
                  ? Math.max(
                      Math.trunc(
                        safeNumber(
                          variant.printedLabels
                        )
                      ),
                      0
                    )
                  : null;
              const wasFullyPrinted =
                previousPrinted !== null &&
                previousStock > 0 &&
                previousPrinted >=
                  previousStock;

              return {
                ...variant,
                stock:
                  previousStock +
                  quantity,
                ...(previousPrinted !== null &&
                wasFullyPrinted
                  ? {
                      printedLabels:
                        previousPrinted +
                        quantity,
                    }
                  : {}),
              };
            })()
          : variant
      );

      if (
        Boolean(reservation.isPromotion) &&
        Boolean(
          state.product?.isPromotion
        ) &&
        safeNumber(
          state.product?.promotionPrice
        ) > 0
      ) {
        const existingIndex =
          state.promotionVariants.findIndex(
            (item) =>
              item.variantId ===
                state.variants[
                  variantIndex
                ].id ||
              normalizeSize(item.size) ===
                normalizeSize(
                  state.variants[
                    variantIndex
                  ].size
                )
          );

        if (existingIndex >= 0) {
          state.promotionVariants =
            state.promotionVariants.map(
              (item, index) =>
                index === existingIndex
                  ? {
                      ...item,
                      quantity:
                        item.quantity +
                        quantity,
                    }
                  : item
            );
        } else {
          state.promotionVariants = [
            ...state.promotionVariants,
            {
              variantId:
                state.variants[
                  variantIndex
                ].id,
              size:
                state.variants[
                  variantIndex
                ].size,
              quantity,
            },
          ];
        }
      }
    });

    for (const state of states.values()) {
      const stock =
        calculateTotalStock(
          state.variants
        );
      const promotionStock =
        getPromotionTotalStock(
          state.promotionVariants
        );

      transaction.update(state.ref, {
        variants: state.variants,
        stock,
        totalStock: stock,
        promotionVariants:
          state.promotionVariants,
        promotionStock,
        updatedAt: serverTimestamp(),
      });
    }

    if (hardDelete) {
      reservationSnapshots.forEach((snapshot) => {
        if (!snapshot.exists()) return;
        transaction.delete(snapshot.ref);
      });

      transaction.delete(groupRef);
      return reservationSnapshots.length;
    }

    reservationSnapshots.forEach((snapshot) => {
      if (!snapshot.exists() || snapshot.data().status !== "active") return;

      transaction.update(snapshot.ref, {
        status: nextStatus,
        [statusDateField]: serverTimestamp(),
        notificationRead: true,
        notificationReadAt: serverTimestamp(),
      });
    });

    transaction.update(groupRef, {
      status: nextStatus,
      [statusDateField]: serverTimestamp(),
      closedByUid: actor?.uid || "",
      closedByName: actor?.name || "",
      closedByEmail: actor?.email || "",
    });

    return reservationSnapshots.length;
  });
}

export async function cancelReservationGroup(groupId, actor = null) {
  return closeReservationGroup({
    groupId,
    nextStatus: "cancelled",
    statusDateField: "cancelledAt",
    actor,
    hardDelete: true,
  });
}

export async function expireReservationGroup(groupId, actor = null) {
  return closeReservationGroup({
    groupId,
    nextStatus: "expired",
    statusDateField: "expiredAt",
    actor,
  });
}

export async function cancelReservation(reservationId, actor = null) {
  const reservation = await getReservationById(reservationId);

  if (!reservation) throw new Error("El apartado no existe.");
  if (!reservation.reservationGroupId) {
    throw new Error("Este apartado antiguo debe migrarse antes de liberarlo.");
  }

  return cancelReservationGroup(reservation.reservationGroupId, actor);
}

export async function expireReservation(reservationId, actor = null) {
  const reservation = await getReservationById(reservationId);

  if (!reservation?.reservationGroupId) return 0;

  return expireReservationGroup(reservation.reservationGroupId, actor);
}

export async function expireOverdueReservations(storeId = STORE_ID) {
  const q = query(
    collection(db, "reservationGroups"),
    where("storeId", "==", storeId),
    where("status", "==", "active")
  );

  const snapshot = await getDocs(q);
  const now = new Date();

  const overdue = snapshot.docs
    .map((item) => ({ id: item.id, ...item.data() }))
    .filter((group) => {
      const expiresAt = group.expiresAt?.toDate?.();
      return expiresAt && expiresAt < now;
    });

  for (const group of overdue) {
    await expireReservationGroup(group.id);
  }

  return overdue.length;
}
/*
 * Un apartado del catálogo con varios productos crea una línea por producto,
 * pero para el admin es una sola notificación (un cliente, un apartado).
 * Cuenta apartados distintos sin leer, no líneas.
 */
export function countUnreadReservationGroups(reservations = []) {
  const unreadGroupKeys = new Set();

  reservations.forEach((reservation) => {
    if (
      reservation?.status !== "active" ||
      reservation?.notificationRead === true
    ) {
      return;
    }

    unreadGroupKeys.add(
      safeString(reservation.reservationGroupId) ||
        safeString(reservation.reservationGroupNumber) ||
        safeString(reservation.clientSessionId) ||
        reservation.id
    );
  });

  return unreadGroupKeys.size;
}
