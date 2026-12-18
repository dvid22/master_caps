import { showPremiumAlert, showPremiumConfirm } from "../../utils/premiumDialog";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  Barcode,
  Camera,
  CheckCircle2,
  Clock,
  Eye,
  FileClock,
  HandCoins,
  Minus,
  PackageSearch,
  Pencil,
  Plus,
  RefreshCcw,
  ScanLine,
  Search,
  Settings2,
  ShoppingBag,
  Trash2,
  X,
} from "lucide-react";

import {
  addReservationGroupPayment,
  cancelReservationGroup,
  completeReservationGroupSale,
  countUnreadReservationGroups,
  createManualReservation,
  expireReservationGroup,
  markReservationsAsRead,
  subscribeReservationGroups,
  subscribeReservations,
  subscribeReservationSettings,
  updateReservationGroup,
  updateReservationSettings,
} from "../../services/reservations.service";

import {
  getEffectiveProductPromotion,
  getProductCoverImage,
  normalizeProductVariants,
  subscribeProducts,
} from "../../services/products.service";

import {
  STORE_ID,
  subscribeCategories,
} from "../../services/categories.service";
import { formatCurrency } from "../../utils/money";
import { getCurrentUserActor } from "../../services/auth.service";
import { useAuth } from "../../context/AuthContext";
import {
  getCustomerByDocument,
  normalizeCustomerDocument,
} from "../../services/customers.service";
import {
  getVariantBarcodeAliases,
  normalizeScannerBarcode,
} from "../../services/barcode.service";
import ProductImage from "../../components/products/ProductImage";

const emptySaleForm = {
  paymentMethod: "efectivo",
  notes: "",
};

const emptyPaymentForm = {
  amount: "",
  paymentMethod: "efectivo",
  notes: "",
};

const emptyQuickReservationProduct = {
  productName: "",
  productCode: "",
  size: "",
  quantity: "1",
  unitPrice: "",
  costPrice: "",
  note: "",
};

function parseMoneyInput(value) {
  return Math.max(
    Number(
      String(value || "")
        .replace(/[^0-9]/g, "")
    ) || 0,
    0
  );
}

function formatMoneyInput(value) {
  const number = parseMoneyInput(value);

  if (!number) {
    return "";
  }

  return new Intl.NumberFormat("es-CO", {
    maximumFractionDigits: 0,
  }).format(number);
}

function formatDate(value) {
  const date = value?.toDate?.();
  if (!date) return "Sin fecha";

  return new Intl.DateTimeFormat("es-CO", {
    day: "2-digit",
    month: "short",
    year: "numeric",
  }).format(date);
}

function getDaysLeft(value) {
  const date = value?.toDate?.();
  if (!date) return null;

  return Math.ceil(
    (date.getTime() - Date.now()) / (1000 * 60 * 60 * 24)
  );
}

function isGroupOverdue(group) {
  if (group?.status !== "active") return false;

  const expiresAt = group.expiresAt?.toDate?.();
  return Boolean(expiresAt) && expiresAt.getTime() < Date.now();
}

function getReservationOrigin(source) {
  if (source === "manual") {
    return {
      label: "Manual",
      detail: "Tienda física",
      className: "bg-black text-white",
    };
  }

  if (source === "catalog-cart" || source === "catalog-single") {
    return {
      label: "Catálogo",
      detail: "Catálogo público",
      className: "bg-sky-50 text-sky-700 ring-1 ring-sky-100",
    };
  }

  return {
    label: "Sin origen",
    detail: "Registro antiguo",
    className: "bg-black/[0.04] text-black/50",
  };
}

function getStatusLabel(status) {
  return (
    {
      active: "Activo",
      completed: "Vendido",
      expired: "Vencido",
      cancelled: "Liberado",
    }[status] || "Sin estado"
  );
}

function getStatusClass(status) {
  return (
    {
      active: "bg-emerald-50 text-emerald-600",
      completed: "bg-emerald-50 text-emerald-600",
      expired: "bg-red-50 text-red-600",
      cancelled: "bg-black/[0.04] text-black/55",
    }[status] || "bg-black/[0.04] text-black/55"
  );
}

function getDueText(group) {
  const daysLeft = getDaysLeft(group.expiresAt);

  if (group.status !== "active") {
    if (group.status === "completed") return "Completado";
    if (group.status === "cancelled") return "Liberado";
    if (group.status === "expired") return "Vencido";
    return "Cerrado";
  }

  if (daysLeft === null) return "Sin vencimiento";
  if (isGroupOverdue(group)) {
    return daysLeft < 0
      ? `Vencido hace ${Math.abs(daysLeft)} día(s)`
      : "Vencido hoy";
  }
  if (daysLeft === 0) return "Vence hoy";
  if (daysLeft === 1) return "1 día restante";

  return `${daysLeft} días restantes`;
}

function getTimestampMilliseconds(value) {
  if (!value) return 0;
  if (typeof value.toMillis === "function") return value.toMillis();
  if (typeof value.seconds === "number") return value.seconds * 1000;

  const date = value?.toDate?.() || new Date(value);
  return Number.isNaN(date?.getTime?.()) ? 0 : date.getTime();
}

function getReservationGroupKey(reservation) {
  const explicitGroupId = String(
    reservation?.reservationGroupId || ""
  ).trim();

  if (explicitGroupId) return explicitGroupId;

  /*
   * Compatibilidad con registros creados antes de reservationGroups.
   * Solo se agrupan juntos cuando comparten cliente, sesión y momento.
   */
  const visitorId = String(
    reservation?.clientVisitorId || ""
  ).trim();
  const sessionId = String(
    reservation?.clientSessionId || ""
  ).trim();
  const customerDocument = String(
    reservation?.customerDocument || ""
  ).trim();
  const groupNumber = String(
    reservation?.reservationGroupNumber || ""
  ).trim();

  if (groupNumber) return `number:${groupNumber}`;

  if (visitorId && sessionId) {
    return `visitor:${visitorId}:session:${sessionId}`;
  }

  const createdBucket = Math.floor(
    getTimestampMilliseconds(
      reservation?.reservedAt || reservation?.createdAt
    ) / 60000
  );

  return [
    "legacy",
    customerDocument || reservation?.customerPhone || "sin-cliente",
    createdBucket,
  ].join(":");
}

function buildFallbackGroup(groupKey, lines) {
  const sortedLines = [...lines].sort(
    (a, b) =>
      Number(a.lineNumber || 0) - Number(b.lineNumber || 0)
  );
  const first = sortedLines[0] || {};

  const subtotal = sortedLines.reduce(
    (total, line) =>
      total +
      Number(
        line.subtotal ??
          Number(line.unitPrice || 0) *
            Number(line.quantity || 1)
      ),
    0
  );

  const totalItems = sortedLines.reduce(
    (total, line) => total + Number(line.quantity || 1),
    0
  );

  const amountPaid = Math.max(
    ...sortedLines.map((line) => Number(line.amountPaid || 0)),
    0
  );

  return {
    id: String(first.reservationGroupId || groupKey),
    groupNumber:
      first.reservationGroupNumber ||
      `AP-${String(first.id || groupKey)
        .replace(/[^a-zA-Z0-9]/g, "")
        .slice(0, 8)
        .toUpperCase()}`,
    customerId: first.customerId || "",
    customerName: first.customerName,
    customerDocument: first.customerDocument,
    customerPhone: first.customerPhone,
    status: first.status,
    source: first.source || "legacy",
    clientVisitorId: first.clientVisitorId || "",
    clientSessionId: first.clientSessionId || "",
    reservationDays: first.reservationDays || 7,
    subtotal,
    discount: 0,
    total: subtotal,
    amountPaid,
    balanceDue: Math.max(subtotal - amountPaid, 0),
    totalItems,
    totalLines: sortedLines.length,
    expiresAt: first.expiresAt,
    reservedAt: first.reservedAt,
    createdAt: first.createdAt,
    paymentHistory: first.paymentHistory || [],
    reservationIds: sortedLines.map((line) => line.id),
    lines: sortedLines,
    legacy: !first.reservationGroupId,
    temporaryGroup: Boolean(first.reservationGroupId),
  };
}

function buildGroups(groups, reservations) {
  const linesByGroup = new Map();

  reservations.forEach((reservation) => {
    const key = getReservationGroupKey(reservation);

    if (!linesByGroup.has(key)) {
      linesByGroup.set(key, []);
    }

    linesByGroup.get(key).push(reservation);
  });

  const normalized = [];
  const consumedKeys = new Set();

  groups.forEach((group) => {
    const directLines =
      linesByGroup.get(group.id) ||
      linesByGroup.get(`number:${group.groupNumber}`) ||
      [];

    consumedKeys.add(group.id);

    if (group.groupNumber) {
      consumedKeys.add(`number:${group.groupNumber}`);
    }

    normalized.push({
      ...group,
      totalLines:
        Number(group.totalLines || 0) || directLines.length,
      totalItems:
        Number(group.totalItems || 0) ||
        directLines.reduce(
          (total, line) =>
            total + Number(line.quantity || 1),
          0
        ),
      lines: [...directLines].sort(
        (a, b) =>
          Number(a.lineNumber || 0) -
          Number(b.lineNumber || 0)
      ),
      legacy: false,
      temporaryGroup: false,
    });
  });

  /*
   * Si el snapshot de las líneas llega antes que el snapshot del grupo,
   * se crea UNA sola tarjeta temporal por reservationGroupId.
   * Antes se creaba una tarjeta por cada línea, que era el error visual.
   */
  linesByGroup.forEach((lines, groupKey) => {
    if (consumedKeys.has(groupKey)) return;

    normalized.push(buildFallbackGroup(groupKey, lines));
  });

  return normalized
    .filter((group) => group.status !== "cancelled")
    .sort((a, b) => {
      const dateA = getTimestampMilliseconds(
        a.reservedAt || a.createdAt
      );
      const dateB = getTimestampMilliseconds(
        b.reservedAt || b.createdAt
      );

      return dateB - dateA;
    });
}

export default function ReservationsPage() {
  const { role } = useAuth();
  const isAdmin = role === "admin";

  const [reservations, setReservations] = useState([]);
  const [reservationGroups, setReservationGroups] = useState([]);
  const [products, setProducts] = useState([]);
  const promotionSettings = null;
  const [categories, setCategories] = useState([]);
  const [settings, setSettings] = useState({
    defaultReservationDays: 7,
  });

  const [selectedGroup, setSelectedGroup] = useState(null);
  const [detailGroup, setDetailGroup] = useState(null);
  const [saleForm, setSaleForm] = useState(emptySaleForm);
  const [paymentForm, setPaymentForm] = useState(emptyPaymentForm);

  const [manualOpen, setManualOpen] = useState(false);
  const [editingGroup, setEditingGroup] = useState(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [paymentOpen, setPaymentOpen] = useState(false);

  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState("all");
  const [dateFilter, setDateFilter] = useState("all");
  const [page, setPage] = useState(1);

  const [loading, setLoading] = useState(true);
  const [processing, setProcessing] = useState(false);

  const reservationsPerPage = 8;

  useEffect(() => {
    setLoading(true);

    const unsubscribeReservations = subscribeReservations(
      setReservations,
      () => {
        setLoading(false);
        showPremiumAlert("No se pudieron escuchar los apartados.");
      },
      STORE_ID
    );

    const unsubscribeGroups = subscribeReservationGroups(
      (data) => {
        setReservationGroups(data);
        setLoading(false);
      },
      () => setLoading(false),
      STORE_ID
    );

    const unsubscribeProducts = subscribeProducts(
      setProducts,
      () => showPremiumAlert("No se pudieron cargar los productos."),
      STORE_ID
    );

    const unsubscribeCategories = subscribeCategories(
      setCategories,
      () => showPremiumAlert("No se pudieron cargar las categorías."),
      STORE_ID
    );

    const unsubscribeSettings = subscribeReservationSettings(
      setSettings,
      () => {},
      STORE_ID
    );

    return () => {
      unsubscribeReservations();
      unsubscribeGroups();
      unsubscribeProducts();
      unsubscribeCategories();
      unsubscribeSettings();
    };
  }, []);

  /*
   * Los apartados antiguos solo guardaron la imagen grande. Si el producto
   * ya tiene miniatura, se usa esa para no descargar 1-2 MB por línea.
   */
  const reservationsWithThumbnails = useMemo(() => {
    if (products.length === 0) return reservations;

    const thumbnailsByProductId = new Map(
      products.map((product) => [
        product.id,
        getProductCoverImage(product).thumbnailUrl || "",
      ])
    );

    return reservations.map((reservation) =>
      reservation.productThumbnailUrl
        ? reservation
        : {
            ...reservation,
            productThumbnailUrl:
              thumbnailsByProductId.get(reservation.productId) || "",
          }
    );
  }, [reservations, products]);

  const groups = useMemo(
    () => buildGroups(reservationGroups, reservationsWithThumbnails),
    [reservationGroups, reservationsWithThumbnails]
  );

  /*
   * Los apartados vencidos ya NO se liberan solos: quedan activos,
   * parpadeando, hasta que el admin confirme si los libera o no.
   */
  const overdueGroupsCount = useMemo(
    () => groups.filter(isGroupOverdue).length,
    [groups]
  );

  const unreadReservations = useMemo(
    () =>
      reservations.filter(
        (reservation) =>
          reservation.status === "active" &&
          reservation.notificationRead !== true
      ),
    [reservations]
  );

  const unreadGroupsCount = useMemo(
    () => countUnreadReservationGroups(reservations),
    [reservations]
  );

  const filteredGroups = useMemo(() => {
    const cleanSearch = search.trim().toLowerCase();

    return groups.filter((group) => {
      const daysLeft = getDaysLeft(group.expiresAt);

      const lineMatches = group.lines.some((line) =>
        [
          line.productName,
          line.productCode,
          line.productSize,
          line.categoryName,
        ].some((value) =>
          String(value || "").toLowerCase().includes(cleanSearch)
        )
      );

      const matchesSearch =
        !cleanSearch ||
        lineMatches ||
        [
          group.groupNumber,
          group.customerName,
          group.customerDocument,
          group.customerPhone,
        ].some((value) =>
          String(value || "").toLowerCase().includes(cleanSearch)
        );

      const matchesStatus =
        statusFilter === "all" || group.status === statusFilter;

      const matchesDate =
        dateFilter === "all" ||
        (dateFilter === "today" &&
          group.status === "active" &&
          daysLeft !== null &&
          daysLeft <= 1 &&
          daysLeft >= 0) ||
        (dateFilter === "soon" &&
          group.status === "active" &&
          daysLeft !== null &&
          daysLeft <= 3 &&
          daysLeft >= 0) ||
        (dateFilter === "overdue" &&
          group.status === "active" &&
          daysLeft !== null &&
          daysLeft < 0);

      return matchesSearch && matchesStatus && matchesDate;
    });
  }, [groups, search, statusFilter, dateFilter]);

  const totalPages = Math.max(
    Math.ceil(filteredGroups.length / reservationsPerPage),
    1
  );

  const paginatedGroups = useMemo(() => {
    const safePage = Math.min(page, totalPages);
    const start = (safePage - 1) * reservationsPerPage;

    return filteredGroups.slice(start, start + reservationsPerPage);
  }, [filteredGroups, page, totalPages]);

  useEffect(() => {
    setPage(1);
  }, [search, statusFilter, dateFilter]);

  function closeActionModals() {
    setSelectedGroup(null);
    setPaymentOpen(false);
    setSaleForm(emptySaleForm);
    setPaymentForm(emptyPaymentForm);
  }

  async function handleMarkAsRead() {
    if (unreadReservations.length === 0) return;

    try {
      setProcessing(true);

      await markReservationsAsRead({
        reservationIds: unreadReservations.map((item) => item.id),
        storeId: STORE_ID,
        actor: getCurrentUserActor(),
      });
    } catch (error) {
      showPremiumAlert(error.message || "No se pudieron marcar como leídos.");
    } finally {
      setProcessing(false);
    }
  }

  function handleCheckExpired() {
    if (overdueGroupsCount === 0) {
      showPremiumAlert("No hay apartados vencidos.");
      return;
    }

    setStatusFilter("all");
    setDateFilter("overdue");
  }

  async function handleReleaseExpired(group) {
    if (group.legacy) {
      showPremiumAlert("Este apartado antiguo debe migrarse antes de liberarlo.");
      return;
    }

    const confirmed = await showPremiumConfirm({
      title: "Apartado vencido",
      message: `${group.groupNumber} de ${group.customerName || "el cliente"} ya venció. ¿Deseas liberarlo? Los productos volverán al inventario y quedará marcado como vencido.`,
      confirmText: "Sí, liberar",
      cancelText: "No, conservarlo",
      tone: "warning",
    });

    if (!confirmed) return;

    try {
      setProcessing(true);
      await expireReservationGroup(group.id, getCurrentUserActor());
      showPremiumAlert("Apartado vencido liberado. Los productos volvieron al inventario.");
    } catch (error) {
      showPremiumAlert(error.message || "No se pudo liberar el apartado.");
    } finally {
      setProcessing(false);
    }
  }

  async function handleCancel(group) {
    if (group.legacy) {
      showPremiumAlert("Este apartado antiguo debe migrarse antes de liberarlo.");
      return;
    }

    const confirmed = await showPremiumConfirm({
      title: "Liberar apartado",
      message: `Se liberará ${group.groupNumber}. Los productos volverán al inventario y el apartado dejará de aparecer en el historial.`,
      confirmText: "Liberar apartado",
      cancelText: "Conservar apartado",
      tone: "warning",
    });

    if (!confirmed) return;

    try {
      setProcessing(true);
      await cancelReservationGroup(group.id, getCurrentUserActor());
      showPremiumAlert("Apartado liberado y eliminado correctamente.");
    } catch (error) {
      showPremiumAlert(error.message || "No se pudo liberar el apartado.");
    } finally {
      setProcessing(false);
    }
  }

  return (
    <main className="min-h-screen bg-white px-3 py-4 sm:px-5 lg:px-6">
      <section className="mx-auto max-w-[1540px]">
        <header className="flex flex-col gap-3 lg:flex-row lg:items-end lg:justify-between">
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="text-[28px] font-medium tracking-[-0.045em]">
                Apartados
              </h1>

              {unreadReservations.length > 0 && (
                <span className="rounded-full bg-red-600 px-3 py-1 text-[12px] font-medium text-white">
                  {unreadGroupsCount} nuevo(s)
                </span>
              )}
            </div>

            <p className="mt-1 text-[13px] text-black/50">
              Controla días, abonos, saldos y ventas de cada apartado.
            </p>
          </div>

          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              onClick={() => setSettingsOpen(true)}
              className="inline-flex h-11 items-center gap-2 rounded-2xl border border-black/[0.08] bg-white px-4 text-[13px] font-medium"
            >
              <Settings2 size={16} />
              {settings.defaultReservationDays} días por defecto
            </button>

            <button
              type="button"
              onClick={() => {
                setEditingGroup(null);
                setManualOpen(true);
              }}
              className="inline-flex h-11 items-center gap-2 rounded-2xl bg-red-600 px-5 text-[13px] font-medium text-white shadow-lg shadow-red-600/20"
            >
              <Plus size={16} />
              Nuevo apartado manual
            </button>

            <button
              type="button"
              onClick={handleMarkAsRead}
              disabled={processing || unreadReservations.length === 0}
              className="inline-flex h-11 items-center gap-2 rounded-2xl border border-black/[0.08] bg-white px-4 text-[13px] font-medium disabled:opacity-40"
            >
              <Eye size={16} />
              Marcar leídos
            </button>

            <button
              type="button"
              onClick={handleCheckExpired}
              disabled={processing}
              className="inline-flex h-11 items-center gap-2 rounded-2xl border border-black/[0.08] bg-white px-4 text-[13px] font-medium"
            >
              <RefreshCcw size={16} />
              Vencidos
              {overdueGroupsCount > 0 && (
                <span className="inline-flex h-5 min-w-5 animate-pulse items-center justify-center rounded-full bg-red-600 px-1.5 text-[11px] font-semibold text-white">
                  {overdueGroupsCount}
                </span>
              )}
            </button>
          </div>
        </header>

        <section className="mt-5 rounded-[26px] bg-white p-3 shadow-[0_16px_45px_rgba(0,0,0,0.04)] ring-1 ring-black/[0.06]">
          <div className="grid gap-3 lg:grid-cols-[1.45fr_0.82fr_0.82fr]">
            <label className="relative block">
              <Search
                size={16}
                className="pointer-events-none absolute left-4 top-1/2 -translate-y-1/2 text-black/35"
              />

              <input
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                className="h-11 w-full rounded-2xl border border-black/[0.08] pl-11 pr-4 text-[13px] outline-none focus:border-red-600 focus:ring-4 focus:ring-red-600/10"
                placeholder="Buscar cliente, apartado o producto..."
              />
            </label>

            <select
              value={statusFilter}
              onChange={(event) => setStatusFilter(event.target.value)}
              className="h-11 rounded-2xl border border-black/[0.08] px-4 text-[13px] outline-none"
            >
              <option value="all">Todos los estados</option>
              <option value="active">Activos</option>
              <option value="completed">Vendidos</option>
              <option value="expired">Vencidos</option>
            </select>

            <select
              value={dateFilter}
              onChange={(event) => setDateFilter(event.target.value)}
              className="h-11 rounded-2xl border border-black/[0.08] px-4 text-[13px] outline-none"
            >
              <option value="all">Fecha límite</option>
              <option value="today">Vencen hoy</option>
              <option value="soon">Vencen pronto</option>
              <option value="overdue">Vencidos activos</option>
            </select>
          </div>

          <section className="mt-4">
            {loading ? (
              <EmptyState text="Cargando apartados..." />
            ) : filteredGroups.length === 0 ? (
              <EmptyState text="No hay apartados registrados." />
            ) : (
              <>
                <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-4">
                  {paginatedGroups.map((group) => (
                    <ReservationGroupCard
                      key={group.id}
                      group={group}
                      processing={processing}
                      onSell={() => {
                        if (group.legacy) {
                          showPremiumAlert(
                            "Este apartado antiguo debe migrarse antes de finalizarlo."
                          );
                          return;
                        }

                        setSelectedGroup(group);
                        setPaymentOpen(false);
                        setSaleForm(emptySaleForm);
                      }}
                      onPayment={() => {
                        if (group.legacy) {
                          showPremiumAlert(
                            "Este apartado antiguo debe migrarse antes de registrar abonos."
                          );
                          return;
                        }

                        setSelectedGroup(group);
                        setPaymentOpen(true);
                        setPaymentForm(emptyPaymentForm);
                      }}
                      onCancel={() => handleCancel(group)}
                      onReleaseExpired={() => handleReleaseExpired(group)}
                      onView={() => setDetailGroup(group)}
                      onEdit={() => {
                        if (group.legacy) {
                          showPremiumAlert(
                            "Este apartado antiguo debe migrarse antes de editarlo."
                          );
                          return;
                        }

                        if (group.status !== "active") {
                          showPremiumAlert(
                            "Solo puedes editar apartados activos."
                          );
                          return;
                        }

                        setEditingGroup(group);
                        setManualOpen(true);
                      }}
                    />
                  ))}
                </div>

                <footer className="mt-4 flex items-center justify-between border-t border-black/[0.06] pt-4">
                  <p className="text-[12px] text-black/50">
                    {filteredGroups.length} apartado(s)
                  </p>

                  <div className="flex gap-2">
                    <button
                      type="button"
                      disabled={page <= 1}
                      onClick={() => setPage((current) => current - 1)}
                      className="h-9 w-9 rounded-xl border border-black/[0.08] disabled:opacity-30"
                    >
                      ‹
                    </button>

                    <span className="flex h-9 items-center rounded-xl bg-red-600 px-4 text-[12px] text-white">
                      {Math.min(page, totalPages)} / {totalPages}
                    </span>

                    <button
                      type="button"
                      disabled={page >= totalPages}
                      onClick={() => setPage((current) => current + 1)}
                      className="h-9 w-9 rounded-xl border border-black/[0.08] disabled:opacity-30"
                    >
                      ›
                    </button>
                  </div>
                </footer>
              </>
            )}
          </section>
        </section>
      </section>

      {manualOpen && (
        <ManualReservationModal
          products={products}
          isAdmin={isAdmin}
          categories={categories}
          promotionSettings={promotionSettings}
          defaultDays={settings.defaultReservationDays}
          initialGroup={editingGroup}
          processing={processing}
          onClose={() => {
            setManualOpen(false);
            setEditingGroup(null);
          }}
          onSubmit={async (payload) => {
            try {
              setProcessing(true);

              if (editingGroup?.id) {
                await updateReservationGroup({
                  groupId: editingGroup.id,
                  ...payload,
                  actor: getCurrentUserActor(),
                });

                showPremiumAlert(
                  "Apartado actualizado correctamente."
                );
              } else {
                await createManualReservation({
                  ...payload,
                  storeId: STORE_ID,
                  actor: getCurrentUserActor(),
                });

                showPremiumAlert(
                  "Apartado manual creado correctamente."
                );
              }

              setManualOpen(false);
              setEditingGroup(null);
            } catch (error) {
              showPremiumAlert(
                error.message ||
                  (editingGroup?.id
                    ? "No se pudo actualizar el apartado."
                    : "No se pudo crear el apartado.")
              );
            } finally {
              setProcessing(false);
            }
          }}
        />
      )}

      {settingsOpen && (
        <SettingsModal
          currentDays={settings.defaultReservationDays}
          processing={processing}
          onClose={() => setSettingsOpen(false)}
          onSave={async (days) => {
            try {
              setProcessing(true);

              await updateReservationSettings({
                storeId: STORE_ID,
                defaultReservationDays: days,
                actor: getCurrentUserActor(),
              });

              setSettingsOpen(false);
            } catch (error) {
              showPremiumAlert(error.message || "No se pudo guardar la configuración.");
            } finally {
              setProcessing(false);
            }
          }}
        />
      )}

      {selectedGroup && paymentOpen && (
        <PaymentModal
          group={selectedGroup}
          form={paymentForm}
          processing={processing}
          onClose={closeActionModals}
          onChange={(field, value) =>
            setPaymentForm((current) => ({
              ...current,
              [field]: value,
            }))
          }
          onSubmit={async (event) => {
            event.preventDefault();

            try {
              setProcessing(true);

              await addReservationGroupPayment({
                groupId: selectedGroup.id,
                amount: paymentForm.amount,
                paymentMethod: paymentForm.paymentMethod,
                notes: paymentForm.notes,
                actor: getCurrentUserActor(),
              });

              closeActionModals();
              showPremiumAlert("Abono registrado correctamente.");
            } catch (error) {
              showPremiumAlert(error.message || "No se pudo registrar el abono.");
            } finally {
              setProcessing(false);
            }
          }}
        />
      )}

      {detailGroup && (
        <ReservationGroupDetailModal
          group={detailGroup}
          onClose={() => setDetailGroup(null)}
          onPayment={() => {
            setSelectedGroup(detailGroup);
            setPaymentOpen(true);
            setPaymentForm(emptyPaymentForm);
            setDetailGroup(null);
          }}
          onSell={() => {
            setSelectedGroup(detailGroup);
            setPaymentOpen(false);
            setSaleForm(emptySaleForm);
            setDetailGroup(null);
          }}
        />
      )}

      {selectedGroup && !paymentOpen && (
        <SaleModal
          group={selectedGroup}
          form={saleForm}
          processing={processing}
          onClose={closeActionModals}
          onChange={(field, value) =>
            setSaleForm((current) => ({
              ...current,
              [field]: value,
            }))
          }
          onSubmit={async (event) => {
            event.preventDefault();

            const balance = Math.max(
              Number(selectedGroup.balanceDue || 0),
              0
            );

            const confirmed = await showPremiumConfirm({
              title: "Confirmar venta",
              message: `Se finalizará ${selectedGroup.groupNumber} y se cobrarán ${formatCurrency(
                balance
              )} restantes.`,
              confirmText: "Confirmar venta",
              cancelText: "Volver",
              tone: "info",
              primaryStyle: "dark",
            });

            if (!confirmed) return;

            try {
              setProcessing(true);

              await completeReservationGroupSale({
                groupId: selectedGroup.id,
                paymentMethod: saleForm.paymentMethod,
                notes: saleForm.notes,
                seller: getCurrentUserActor(),
              });

              closeActionModals();
              showPremiumAlert("Venta finalizada correctamente.");
            } catch (error) {
              showPremiumAlert(error.message || "No se pudo finalizar la venta.");
            } finally {
              setProcessing(false);
            }
          }}
        />
      )}
    </main>
  );
}

function ReservationGroupCard({
  group,
  processing,
  onSell,
  onPayment,
  onCancel,
  onReleaseExpired,
  onView,
  onEdit,
}) {
  const subtotal = Number(group.subtotal || 0);
  const discount = Math.max(Number(group.discount || 0), 0);
  const total = Number(
    group.total ?? Math.max(subtotal - discount, 0)
  );
  const paid = Number(group.amountPaid || 0);
  const balance = Math.max(Number(group.balanceDue ?? total - paid), 0);
  const isActive = group.status === "active";
  const overdue = isGroupOverdue(group);
  const origin = getReservationOrigin(group.source);
  const lines = Array.isArray(group.lines) ? group.lines : [];
  const visibleLines = lines.slice(0, 3);

  return (
    <article
      className={`overflow-hidden rounded-[24px] bg-white transition hover:-translate-y-0.5 ${
        overdue
          ? "animate-overdue-blink ring-2 ring-red-500"
          : "shadow-[0_16px_46px_rgba(0,0,0,0.045)] ring-1 ring-black/[0.06] hover:shadow-[0_24px_62px_rgba(0,0,0,0.075)]"
      }`}
    >
      {overdue && (
        <div className="flex items-center justify-between gap-2 bg-red-600 px-3.5 py-2 text-white">
          <p className="flex items-center gap-1.5 text-[10px] font-medium">
            <Clock size={13} />
            Apartado vencido · ¿Liberarlo?
          </p>
          <button
            type="button"
            onClick={onReleaseExpired}
            disabled={processing}
            className="rounded-lg bg-white px-2.5 py-1 text-[9px] font-semibold text-red-600 disabled:opacity-50"
          >
            Revisar
          </button>
        </div>
      )}

      <div className="p-3.5">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-1.5">
              <p className="text-[10px] font-medium uppercase tracking-[0.08em] text-red-600">{group.groupNumber}</p>
              <span title={origin.detail} className={`rounded-full px-2 py-0.5 text-[8px] font-semibold uppercase tracking-[0.06em] ${origin.className}`}>{origin.label}</span>
            </div>
            <h3 className="mt-1 truncate text-[16px] font-medium tracking-[-0.025em]">{group.customerName || "Sin cliente"}</h3>
            <p className="mt-1 text-[10px] text-black/42">{group.totalItems || 0} prenda(s) · {group.totalLines || lines.length || 0} línea(s)</p>
          </div>
          <span className={`shrink-0 rounded-full px-3 py-1.5 text-[9px] font-medium ${getStatusClass(group.status)}`}>{getStatusLabel(group.status)}</span>
        </div>

        <div className="mt-3 space-y-2">
          {visibleLines.map((line) => {
            const quantity = Number(line.quantity || 1);
            const unitPrice = Number(line.unitPrice || 0);
            const subtotal = Number(line.subtotal ?? quantity * unitPrice);
            return (
              <div key={line.id} className="flex items-center gap-2.5 rounded-[16px] border border-black/[0.055] bg-white p-2">
                <div className="flex h-12 w-12 shrink-0 items-center justify-center overflow-hidden rounded-[13px] bg-black/[0.025]">
                  {line.productImageUrl ? <ProductImage image={{ url: line.productImageUrl, thumbnailUrl: line.productThumbnailUrl }} alt={line.productName || "Producto"} className="h-full w-full" imgClassName="h-full w-full bg-white object-contain p-1" /> : <Camera size={17} className="text-black/25" />}
                </div>
                <div className="min-w-0 flex-1">
                  <p className="truncate text-[11px] font-medium">{line.productName || "Producto"}</p>
                  <p className="mt-0.5 truncate text-[8px] text-black/40">Talla {line.productSize || line.size || "Talla única"} · {quantity} unidad(es)</p>
                </div>
                <p className="shrink-0 text-[10px] font-medium">{formatCurrency(subtotal)}</p>
              </div>
            );
          })}
        </div>

        <div className="mt-3 grid grid-cols-2 gap-2">
          <button
            type="button"
            onClick={onView}
            className="inline-flex h-9 items-center justify-center gap-1.5 rounded-xl border border-black/[0.07] text-[9px] font-medium text-black/60 transition hover:border-red-200 hover:bg-red-50 hover:text-red-600"
          >
            <Eye size={13} />
            Ver detalles
          </button>

          <button
            type="button"
            onClick={onEdit}
            disabled={!isActive || processing}
            className="inline-flex h-9 items-center justify-center gap-1.5 rounded-xl border border-black/[0.07] text-[9px] font-medium text-black/60 transition hover:border-red-200 hover:bg-red-50 hover:text-red-600 disabled:cursor-not-allowed disabled:opacity-30"
          >
            <Pencil size={12} />
            Editar
          </button>
        </div>
      </div>

      <div className="border-t border-black/[0.055] bg-black/[0.015] px-3.5 py-3">
        <div className="grid grid-cols-3 divide-x divide-black/[0.06]">
          <ReservationMetric label="Total" value={formatCurrency(total)} />
          <ReservationMetric label="Pagado" value={formatCurrency(paid)} success />
          <ReservationMetric label="Saldo" value={formatCurrency(balance)} danger={balance > 0} success={balance <= 0} />
        </div>
        <div className="mt-3 flex items-center justify-between gap-3 rounded-xl bg-white px-3 py-2 ring-1 ring-black/[0.05]">
          <div><p className="text-[8px] text-black/38">Fecha límite</p><p className="mt-0.5 text-[9px] font-medium">{formatDate(group.expiresAt)}</p></div>
          <span className={`rounded-full px-2.5 py-1 text-[8px] font-medium ${overdue ? "bg-red-50 text-red-600" : "bg-amber-50 text-amber-700"}`}>{getDueText(group)}</span>
        </div>
        <div className="mt-3">
          {isActive ? (
            <div className="grid grid-cols-3 gap-2">
              <button type="button" onClick={onPayment} disabled={processing || balance <= 0} className="inline-flex h-10 items-center justify-center gap-1 rounded-xl border border-emerald-200 text-[10px] font-medium text-emerald-600 disabled:opacity-30"><HandCoins size={14}/>Abono</button>
              <button type="button" onClick={onSell} disabled={processing} className="inline-flex h-10 items-center justify-center gap-1 rounded-xl bg-red-600 text-[10px] font-medium text-white"><ShoppingBag size={14}/>Vender</button>
              <button type="button" onClick={overdue ? onReleaseExpired : onCancel} disabled={processing} className="inline-flex h-10 items-center justify-center gap-1 rounded-xl border border-black/[0.08] text-[10px] font-medium"><Trash2 size={14}/>Liberar</button>
            </div>
          ) : group.status === "completed" ? (
            <div className="flex h-10 items-center justify-center gap-2 rounded-xl bg-emerald-50 text-[11px] font-medium text-emerald-600"><CheckCircle2 size={15}/>Venta registrada</div>
          ) : (
            <div className="flex h-10 items-center justify-center gap-2 rounded-xl bg-black/[0.035] text-[11px] text-black/55"><Clock size={15}/>Cerrado</div>
          )}
        </div>
      </div>
    </article>
  );
}

function ReservationMetric({ label, value, danger = false, success = false }) {
  return <div className="min-w-0 px-2 text-center"><p className="text-[7px] text-black/36">{label}</p><p className={`mt-1 truncate text-[10px] font-medium ${danger ? "text-red-600" : success ? "text-emerald-600" : "text-black"}`}>{value}</p></div>;
}

function ReservationGroupDetailModal({ group, onClose, onPayment, onSell }) {
  const lines = Array.isArray(group.lines) ? group.lines : [];
  const subtotal = Number(group.subtotal || 0);
  const discount = Math.max(Number(group.discount || 0), 0);
  const total = Number(
    group.total ?? Math.max(subtotal - discount, 0)
  );
  const paid = Number(group.amountPaid || 0);
  const balance = Math.max(Number(group.balanceDue ?? total - paid), 0);
  const canOperate = group.status === "active";

  return (
    <ModalShell title={`Detalle · ${group.groupNumber}`} subtitle={`${group.customerName || "Sin cliente"} · ${group.totalItems || 0} prenda(s)`} onClose={onClose} maxWidth="max-w-[860px]">
      <div className="grid gap-3 sm:grid-cols-5">
        <DetailSummary label="Subtotal" value={formatCurrency(subtotal)} />
        <DetailSummary label="Descuento" value={formatCurrency(discount)} danger={discount > 0} />
        <DetailSummary label="Total" value={formatCurrency(total)} />
        <DetailSummary label="Pagado" value={formatCurrency(paid)} success />
        <DetailSummary label="Saldo" value={formatCurrency(balance)} danger={balance > 0} />
      </div>
      <div className="mt-4 max-h-[48vh] space-y-2 overflow-y-auto pr-1">
        {lines.map((line) => {
          const quantity = Number(line.quantity || 1);
          const unitPrice = Number(line.unitPrice || 0);
          const subtotal = Number(line.subtotal ?? quantity * unitPrice);
          return (
            <article key={line.id} className="grid gap-3 rounded-[18px] border border-black/[0.06] bg-white p-3 sm:grid-cols-[70px_minmax(0,1fr)_auto] sm:items-center">
              <div className="flex h-[70px] w-[70px] items-center justify-center overflow-hidden rounded-[16px] bg-black/[0.025]">{line.productImageUrl ? <ProductImage image={{ url: line.productImageUrl, thumbnailUrl: line.productThumbnailUrl }} alt={line.productName || "Producto"} className="h-full w-full" imgClassName="h-full w-full bg-white object-contain p-1.5" /> : <Camera size={22} className="text-black/25"/>}</div>
              <div className="min-w-0"><p className="truncate text-[13px] font-medium">{line.productName || "Producto"}</p><p className="mt-1 text-[9px] text-black/42">Código: {line.productCode || "Sin código"} · Talla {line.productSize || line.size || "Talla única"}</p><div className="mt-2 flex flex-wrap gap-2"><span className="rounded-full bg-black/[0.035] px-2.5 py-1 text-[8px] text-black/55">{quantity} unidad(es)</span><span className="rounded-full bg-red-50 px-2.5 py-1 text-[8px] text-red-600">{formatCurrency(unitPrice)} c/u</span></div></div>
              <div className="text-left sm:text-right"><p className="text-[8px] text-black/38">Subtotal</p><p className="mt-1 text-[13px] font-medium">{formatCurrency(subtotal)}</p></div>
            </article>
          );
        })}
      </div>
      <div className="mt-4 grid gap-3 rounded-[18px] bg-black/[0.025] p-3 sm:grid-cols-2"><InfoRow label="Documento" value={group.customerDocument || "Sin documento"}/><InfoRow label="Teléfono" value={group.customerPhone || "Sin teléfono"}/><InfoRow label="Vencimiento" value={`${formatDate(group.expiresAt)} · ${getDueText(group)}`}/><InfoRow label="Origen" value={getReservationOrigin(group.source).detail}/></div>
      {canOperate && <div className="mt-4 grid grid-cols-2 gap-2"><button type="button" onClick={onPayment} disabled={balance <= 0} className="inline-flex h-11 items-center justify-center gap-2 rounded-xl border border-emerald-200 text-[11px] font-medium text-emerald-600 disabled:opacity-35"><HandCoins size={15}/>Registrar abono</button><button type="button" onClick={onSell} className="inline-flex h-11 items-center justify-center gap-2 rounded-xl bg-red-600 text-[11px] font-medium text-white"><ShoppingBag size={15}/>Finalizar venta</button></div>}
    </ModalShell>
  );
}

function DetailSummary({ label, value, danger = false, success = false }) {
  return <div className="rounded-[16px] bg-black/[0.025] px-3 py-2.5"><p className="text-[8px] text-black/38">{label}</p><p className={`mt-1 truncate text-[12px] font-medium ${danger ? "text-red-600" : success ? "text-emerald-600" : ""}`}>{value}</p></div>;
}

function normalizeManualVariants(product) {
  return normalizeProductVariants(
    product?.variants,
    product?.size,
    product?.stock
  );
}

function getManualAvailableVariants(product) {
  return normalizeManualVariants(product).filter(
    (variant) => Number(variant.stock || 0) > 0
  );
}

function getManualTotalStock(product) {
  return normalizeManualVariants(product).reduce(
    (total, variant) => total + Number(variant.stock || 0),
    0
  );
}

function normalizeReservationScannerValue(value) {
  return normalizeScannerBarcode(value);
}

function getManualStockStatus(stock) {
  const value = Number(stock || 0);

  if (value <= 0) {
    return {
      label: "Agotado",
      filter: "empty",
      badgeClass: "bg-red-50 text-red-600",
      stockClass: "text-red-600",
    };
  }

  if (value <= 3) {
    return {
      label: "Stock bajo",
      filter: "low",
      badgeClass: "bg-orange-50 text-orange-600",
      stockClass: "text-orange-600",
    };
  }

  return {
    label: "Disponible",
    filter: "available",
    badgeClass: "bg-emerald-50 text-emerald-600",
    stockClass: "text-emerald-600",
  };
}

function ManualReservationModal({
  products,
  isAdmin = false,
  categories,
  promotionSettings,
  defaultDays,
  initialGroup = null,
  processing,
  onClose,
  onSubmit,
}) {
  const isEditing = Boolean(initialGroup?.id);

  function getCurrentPromotion(product) {
    return getEffectiveProductPromotion(
      product,
      promotionSettings
    );
  }

  function isCurrentPromotion(product) {
    return getCurrentPromotion(product).active;
  }

  const [form, setForm] = useState(() => ({
    customerId: initialGroup?.customerId || "",
    customerName: initialGroup?.customerName || "",
    customerDocument:
      initialGroup?.customerDocument || "",
    customerPhone:
      initialGroup?.customerPhone || "",
    reservationDays: String(
      initialGroup?.reservationDays ||
        defaultDays ||
        7
    ),
    initialPayment: isEditing
      ? formatMoneyInput(
          initialGroup?.amountPaid || 0
        )
      : "",
    initialPaymentMethod:
      initialGroup?.initialPaymentMethod ||
      "efectivo",
    // Pago inicial mixto: varios métodos, máximo una financiera (Addi o Sistecrédito).
    initialPayments: [{ paymentMethod: "efectivo", amount: "" }],
    discount: formatMoneyInput(
      initialGroup?.discount || 0
    ),
    notes: initialGroup?.notes || "",
  }));

  function lineMatches(
    line,
    productId,
    variantId,
    promotionMode
  ) {
    return (
      String(line?.productId || "") ===
        String(productId || "") &&
      String(
        line?.variantId || "legacy-variant"
      ) ===
        String(variantId || "legacy-variant") &&
      Boolean(line?.isPromotion) ===
        Boolean(promotionMode)
    );
  }

  function getReservedByVariant(
    productId,
    variantId,
    promotionMode = false
  ) {
    return (initialGroup?.lines || []).reduce(
      (total, line) =>
        lineMatches(
          line,
          productId,
          variantId,
          promotionMode
        )
          ? total + Number(line.quantity || 0)
          : total,
      0
    );
  }

  function getEditAvailableStock(
    product,
    variant,
    promotionMode = false
  ) {
    const reservedNormal = getReservedByVariant(
      product.id,
      variant.id,
      false
    );
    const reservedPromotion = getReservedByVariant(
      product.id,
      variant.id,
      true
    );
    const reservedTotal = reservedNormal + reservedPromotion;

    if (isCurrentPromotion(product)) {
      // Una promoción actual no puede recibir nuevas unidades en apartado.
      // Si estamos editando un apartado histórico, solo dejamos conservar
      // como máximo lo que ya estaba separado.
      return promotionMode
        ? reservedPromotion
        : reservedNormal;
    }

    return Math.max(Number(variant.stock || 0), 0) + reservedTotal;
  }

  const [items, setItems] = useState(() =>
    (initialGroup?.lines || [])
      .map((line) => {
        if (Boolean(line.isManual)) {
          const manualLineId =
            String(line.manualLineId || line.id || "").trim();

          return {
            key: `manual__${manualLineId}`,
            isManual: true,
            manualLineId,
            productId: "",
            productName:
              line.productName || "Producto rápido",
            productCode:
              line.productCode || "",
            product: null,
            variantId: "",
            size:
              line.productSize ||
              line.size ||
              "Talla única",
            variant: null,
            quantity: Number(line.quantity || 1),
            stock: 999999,
            unitPrice: Number(line.unitPrice || 0),
            costPrice: Number(line.costPrice || 0),
            isPromotion: false,
            promotionPrice: 0,
            promotionNote: "",
            manualNote:
              line.manualNote ||
              line.note ||
              "",
          };
        }

        const product = products.find(
          (item) => item.id === line.productId
        );

        if (!product) return null;

        const variant =
          normalizeManualVariants(product).find(
            (item) =>
              item.id ===
              (line.variantId || "legacy-variant")
          ) || null;

        if (!variant) return null;

        const isPromotion =
          Boolean(line.isPromotion);

        return {
          key: `${product.id}__${variant.id}__${
            isPromotion ? "promo" : "normal"
          }`,
          isManual: false,
          productId: product.id,
          productName:
            line.productName || product.name,
          productCode:
            line.productCode ||
            product.code ||
            "",
          product,
          variantId: variant.id,
          size:
            line.productSize ||
            line.size ||
            variant.size ||
            "Talla única",
          variant,
          quantity: Number(line.quantity || 1),
          stock: getEditAvailableStock(
            product,
            variant,
            isPromotion
          ),
          unitPrice: Number(
            line.unitPrice ||
              product.salePrice ||
              0
          ),
          costPrice: Number(
            line.costPrice ||
              product.costPrice ||
              0
          ),
          isPromotion,
          promotionPrice: Number(
            line.promotionPrice || 0
          ),
          promotionNote:
            line.promotionNote || "",
        };
      })
      .filter(Boolean)
  );

  const [search, setSearch] = useState("");
  const [categoryFilter, setCategoryFilter] = useState("all");
  const [sizeFilter, setSizeFilter] = useState("all");
  const [stockFilter, setStockFilter] = useState("available");
  const [variantProduct, setVariantProduct] = useState(null);
  const [quickProductOpen, setQuickProductOpen] = useState(false);

  const [scannerValue, setScannerValue] = useState("");
  const [scannerStatus, setScannerStatus] = useState(null);
  const scannerInputRef = useRef(null);
  const scannerLockRef = useRef({ code: "", timestamp: 0 });

  const [customerLookup, setCustomerLookup] = useState({
    status: "idle",
    document: "",
    customer: null,
  });

  useEffect(() => {
    const initialFocusId = window.setTimeout(() => {
      if (!variantProduct) {
        scannerInputRef.current?.focus();
      }
    }, 80);

    const focusScanner = (event) => {
      const target = event.target;
      const isInteractiveElement =
        target instanceof HTMLInputElement ||
        target instanceof HTMLTextAreaElement ||
        target instanceof HTMLSelectElement ||
        target instanceof HTMLButtonElement ||
        target instanceof HTMLAnchorElement ||
        target?.isContentEditable;

      if (!isInteractiveElement && !variantProduct) {
        scannerInputRef.current?.focus();
      }
    };

    window.addEventListener("keydown", focusScanner);

    return () => {
      window.clearTimeout(initialFocusId);
      window.removeEventListener("keydown", focusScanner);
    };
  }, [variantProduct]);

  useEffect(() => {
    const documentNumber = normalizeCustomerDocument(
      form.customerDocument
    );

    if (!documentNumber) {
      setCustomerLookup({
        status: "idle",
        document: "",
        customer: null,
      });
      return undefined;
    }

    let cancelled = false;

    setCustomerLookup({
      status: "searching",
      document: documentNumber,
      customer: null,
    });

    const timeoutId = window.setTimeout(async () => {
      try {
        const customer = await getCustomerByDocument(
          documentNumber,
          STORE_ID
        );

        if (cancelled) return;

        if (customer) {
          setForm((current) => {
            if (
              normalizeCustomerDocument(current.customerDocument) !==
              documentNumber
            ) {
              return current;
            }

            return {
              ...current,
              customerId: customer.id,
              customerName: customer.fullName || "",
              customerPhone: customer.phone || "",
            };
          });

          setCustomerLookup({
            status: "found",
            document: documentNumber,
            customer,
          });
          return;
        }

        setForm((current) => {
          if (
            normalizeCustomerDocument(current.customerDocument) !==
            documentNumber
          ) {
            return current;
          }

          return {
            ...current,
            customerId: "",
          };
        });

        setCustomerLookup({
          status: "not-found",
          document: documentNumber,
          customer: null,
        });
      } catch (error) {
        if (cancelled) return;

        console.error("No se pudo buscar el cliente:", error);

        setCustomerLookup({
          status: "error",
          document: documentNumber,
          customer: null,
        });
      }
    }, 450);

    return () => {
      cancelled = true;
      window.clearTimeout(timeoutId);
    };
  }, [form.customerDocument]);

  function handleCustomerDocumentChange(value) {
    const documentNumber = normalizeCustomerDocument(value).slice(0, 15);

    setForm((current) => ({
      ...current,
      customerId: "",
      customerDocument: documentNumber,
      customerName: "",
      customerPhone: "",
    }));
  }

  const availableSizes = useMemo(() => {
    const sizes = products.flatMap((product) =>
      normalizeManualVariants(product).map((variant) => variant.size)
    );

    return [...new Set(sizes)]
      .filter(Boolean)
      .sort((a, b) => String(a).localeCompare(String(b)));
  }, [products]);

  const filteredProducts = useMemo(() => {
    const cleanSearch = search.trim().toLowerCase();

    return products.filter((product) => {
      const variants = normalizeManualVariants(product);
      const stock = getManualTotalStock(product);
      const stockStatus = getManualStockStatus(stock);

      const matchesSearch =
        !cleanSearch ||
        String(product.name || "").toLowerCase().includes(cleanSearch) ||
        String(product.code || "").toLowerCase().includes(cleanSearch) ||
        String(product.categoryName || "")
          .toLowerCase()
          .includes(cleanSearch) ||
        variants.some((variant) =>
          String(variant.size || "").toLowerCase().includes(cleanSearch)
        );

      const matchesCategory =
        categoryFilter === "all" || product.categoryId === categoryFilter;

      const matchesSize =
        sizeFilter === "all" ||
        variants.some((variant) => variant.size === sizeFilter);

      const matchesStock =
        stockFilter === "all" ||
        (stockFilter === "available" && stock > 0) ||
        (stockFilter === "low" && stock > 0 && stock <= 3) ||
        (stockFilter === "empty" && stock <= 0);

      return matchesSearch && matchesCategory && matchesSize && matchesStock;
    });
  }, [products, search, categoryFilter, sizeFilter, stockFilter]);

  const subtotal = useMemo(
    () =>
      items.reduce(
        (total, item) =>
          total + Number(item.unitPrice || 0) * Number(item.quantity || 0),
        0
      ),
    [items]
  );

  const discount = parseMoneyInput(form.discount);
  const total = Math.max(subtotal - discount, 0);
  const initialPaymentLines = form.initialPayments
    .map((line) => ({
      paymentMethod: line.paymentMethod,
      amount: parseMoneyInput(line.amount),
    }))
    .filter((line) => line.amount > 0);
  const initialDeferredLine = initialPaymentLines.find((line) =>
    ["addi", "sistecredito"].includes(line.paymentMethod)
  );
  const hasPromotionItems = items.some((item) => Boolean(item.isPromotion));
  const initialPayment = isEditing
    ? Math.max(
        Number(initialGroup?.amountPaid || 0),
        0
      )
    : initialPaymentLines.reduce((sum, line) => sum + line.amount, 0);
  const balance = Math.max(total - initialPayment, 0);

  function updateInitialPaymentLine(index, field, value) {
    setForm((current) => ({
      ...current,
      initialPayments: current.initialPayments.map((line, lineIndex) =>
        lineIndex === index ? { ...line, [field]: value } : line
      ),
    }));
  }

  function addInitialPaymentLine() {
    setForm((current) => {
      const used = current.initialPayments.map((line) => line.paymentMethod);
      const nextMethod =
        ["efectivo", "nequi", "transferencia", "daviplata", "tarjeta", "addi", "sistecredito", "otro"].find(
          (method) => !used.includes(method)
        ) || "otro";

      return {
        ...current,
        initialPayments: [
          ...current.initialPayments,
          { paymentMethod: nextMethod, amount: "" },
        ],
      };
    });
  }

  function removeInitialPaymentLine(index) {
    setForm((current) => ({
      ...current,
      initialPayments:
        current.initialPayments.length > 1
          ? current.initialPayments.filter((_, lineIndex) => lineIndex !== index)
          : current.initialPayments,
    }));
  }
  const totalItems = items.reduce(
    (total, item) => total + Number(item.quantity || 0),
    0
  );

  function findProductFromScanner(rawValue) {
    const scannedCode = normalizeReservationScannerValue(rawValue);

    if (!scannedCode) return null;

    const variantMatches = [];

    for (const product of products) {
      const variants = normalizeManualVariants(product);

      for (let index = 0; index < variants.length; index += 1) {
        const variant = variants[index];

        const aliases = getVariantBarcodeAliases(
          product,
          variant,
          index
        ).map(normalizeReservationScannerValue);

        if (aliases.includes(scannedCode)) {
          variantMatches.push({ product, variant });
        }
      }
    }

    if (variantMatches.length === 1) {
      return variantMatches[0];
    }

    if (variantMatches.length > 1) {
      return {
        ambiguous: true,
        scannedCode,
        matches: variantMatches,
      };
    }

    const productMatches = products.filter(
      (product) =>
        normalizeReservationScannerValue(product.code) === scannedCode ||
        normalizeReservationScannerValue(product.barcode) === scannedCode
    );

    if (productMatches.length === 1) {
      return {
        product: productMatches[0],
        variant: null,
      };
    }

    if (productMatches.length > 1) {
      return {
        ambiguous: true,
        scannedCode,
        matches: productMatches.map((product) => ({
          product,
          variant: null,
        })),
      };
    }

    return null;
  }

  function addScannedVariant(product, variant) {
    if (isCurrentPromotion(product)) {
      const promo = getCurrentPromotion(product);
      setScannerStatus({
        type: "error",
        message: `${product.name} está en promoción (-${promo.percentage}%) y no puede apartarse.`,
      });
      return;
    }

    const stock = getEditAvailableStock(
      product,
      variant,
      false
    );

    const key = `${product.id}__${variant.id}__normal`;
    const existing = items.find((item) => item.key === key);

    if (stock <= 0) {
      setScannerStatus({
        type: "error",
        message: `La talla ${variant.size} de ${product.name} no tiene unidades normales disponibles.`,
      });
      return;
    }

    if (existing && Number(existing.quantity || 0) >= stock) {
      setScannerStatus({
        type: "error",
        message: `Ya agregaste las ${stock} unidad(es) disponibles de ${product.name} talla ${variant.size}.`,
      });
      return;
    }

    addToCart(product, variant, false);

    setScannerStatus({
      type: "success",
      message: `${product.name} · ${variant.size} agregado al apartado`,
    });
  }

  function processScannedCode(rawValue) {
    const scannedCode = normalizeReservationScannerValue(rawValue);

    if (!scannedCode) return;

    const now = Date.now();

    if (
      scannerLockRef.current.code === scannedCode &&
      now - scannerLockRef.current.timestamp < 650
    ) {
      return;
    }

    scannerLockRef.current = {
      code: scannedCode,
      timestamp: now,
    };

    const match = findProductFromScanner(scannedCode);

    if (!match) {
      setScannerStatus({
        type: "error",
        message: `No se encontró el código ${scannedCode}`,
      });
      return;
    }

    if (match.ambiguous) {
      console.error(
        "Código asociado a más de una variante o producto:",
        match
      );

      setScannerStatus({
        type: "error",
        message:
          `El código ${scannedCode} está duplicado. ` +
          "No se agregó ningún producto por seguridad.",
      });
      return;
    }

    if (match.variant) {
      addScannedVariant(match.product, match.variant);
      return;
    }

    const availableVariants = normalizeManualVariants(
      match.product
    ).filter(
      (variant) =>
        getEditAvailableStock(
          match.product,
          variant,
          false
        ) > 0
    );

    if (availableVariants.length === 0) {
      setScannerStatus({
        type: "error",
        message: `${match.product.name} no tiene stock normal disponible para apartar.`,
      });
      return;
    }

    if (availableVariants.length === 1) {
      addScannedVariant(match.product, availableVariants[0]);
      return;
    }

    setVariantProduct(match.product);
    setScannerStatus({
      type: "info",
      message: `${match.product.name} encontrado. Selecciona la talla para agregarlo.`,
    });
  }

  function submitScannerValue() {
    processScannedCode(scannerValue);
    setScannerValue("");

    window.setTimeout(() => {
      if (!variantProduct) {
        scannerInputRef.current?.focus();
      }
    }, 30);
  }

  function handleScannerKeyDown(event) {
    if (event.key !== "Enter") return;

    event.preventDefault();
    event.stopPropagation();
    submitScannerValue();
  }

  function openProduct(product) {
    if (isCurrentPromotion(product)) {
      const promo = getCurrentPromotion(product);
      showPremiumAlert(
        `${product.name} está en promoción (-${promo.percentage}%). Las promociones son de venta directa y no pueden apartarse.`
      );
      return;
    }

    const variants = normalizeManualVariants(
      product
    ).filter(
      (variant) =>
        getEditAvailableStock(
          product,
          variant,
          false
        ) > 0
    );

    if (variants.length === 0) {
      showPremiumAlert("Este producto no tiene stock disponible.");
      return;
    }

    if (variants.length === 1) {
      addToCart(product, variants[0]);
      return;
    }

    setVariantProduct(product);
  }

  function addToCart(
    product,
    variant,
    isPromotion = false
  ) {
    if (isCurrentPromotion(product)) {
      showPremiumAlert(
        `${product.name} está en promoción y no puede agregarse a un apartado.`
      );
      return;
    }

    const stock = getEditAvailableStock(
      product,
      variant,
      isPromotion
    );

    if (stock <= 0) {
      showPremiumAlert(`La talla ${variant.size} está agotada.`);
      return;
    }

    const key = `${product.id}__${variant.id}__${
      isPromotion ? "promo" : "normal"
    }`;

    setItems((current) => {
      const existing = current.find((item) => item.key === key);

      if (existing) {
        if (existing.quantity >= stock) {
          showPremiumAlert(
            `Solo hay ${stock} unidad(es) disponibles de ${product.name} talla ${variant.size}.`
          );
          return current;
        }

        return current.map((item) =>
          item.key === key
            ? { ...item, quantity: item.quantity + 1 }
            : item
        );
      }

      return [
        ...current,
        {
          key,
          productId: product.id,
          productName: product.name,
          productCode: product.code || "",
          product,
          variantId: variant.id,
          size: variant.size || "Talla única",
          variant,
          quantity: 1,
          stock,
          unitPrice: isPromotion
            ? Number(product.promotionPrice || 0)
            : Number(product.salePrice || 0),
          isPromotion,
          promotionPrice: isPromotion
            ? Number(product.promotionPrice || 0)
            : 0,
          promotionNote: isPromotion
            ? String(product.promotionNote || "")
            : "",
        },
      ];
    });

    setVariantProduct(null);
  }

  function addQuickReservationProduct(quickForm) {
    const productName = String(
      quickForm.productName || ""
    ).trim();
    const quantity = Math.max(
      Math.trunc(Number(quickForm.quantity || 0)),
      0
    );
    const unitPrice = parseMoneyInput(
      quickForm.unitPrice
    );
    const costPrice = isAdmin
      ? parseMoneyInput(quickForm.costPrice)
      : 0;
    const size =
      String(quickForm.size || "").trim() ||
      "Talla única";

    if (!productName) {
      showPremiumAlert(
        "Escribe el nombre del producto."
      );
      return false;
    }

    if (quantity <= 0) {
      showPremiumAlert(
        "La cantidad debe ser mayor a cero."
      );
      return false;
    }

    if (unitPrice <= 0) {
      showPremiumAlert(
        "El precio de venta debe ser mayor a cero."
      );
      return false;
    }

    const manualLineId = `manual-${Date.now()}-${Math.random()
      .toString(36)
      .slice(2, 7)}`;

    setItems((current) => [
      ...current,
      {
        key: `manual__${manualLineId}`,
        isManual: true,
        manualLineId,
        productId: "",
        productName,
        productCode:
          String(
            quickForm.productCode || ""
          ).trim(),
        product: null,
        variantId: "",
        size,
        variant: null,
        quantity,
        stock: 999999,
        unitPrice,
        costPrice,
        isPromotion: false,
        promotionPrice: 0,
        promotionNote: "",
        manualNote:
          String(quickForm.note || "").trim(),
      },
    ]);

    setScannerStatus({
      type: "success",
      message: `${productName} agregado como producto rápido al apartado`,
    });

    setQuickProductOpen(false);
    return true;
  }

  function updateItemQuantity(key, nextQuantity) {
    setItems((current) =>
      current.map((item) => {
        if (item.key !== key) return item;

        if (item.isManual) {
          return {
            ...item,
            quantity: Math.max(
              Math.trunc(Number(nextQuantity || 1)),
              1
            ),
          };
        }

        const safeQuantity = Math.min(
          Math.max(Number(nextQuantity || 1), 1),
          Number(item.stock || 1)
        );

        return { ...item, quantity: safeQuantity };
      })
    );
  }

  function removeItem(key) {
    setItems((current) => current.filter((item) => item.key !== key));
  }

  function submit(event) {
    event.preventDefault();

    if (!form.customerDocument.trim()) {
      showPremiumAlert("Escribe la cédula del cliente.");
      return;
    }

    if (customerLookup.status === "searching") {
      showPremiumAlert("Espera un momento mientras verificamos la cédula.");
      return;
    }

    if (customerLookup.status === "error") {
      showPremiumAlert("No pudimos verificar el cliente. Intenta nuevamente.");
      return;
    }

    if (!form.customerName.trim()) {
      showPremiumAlert("Escribe el nombre del cliente.");
      return;
    }

    if (items.length === 0) {
      showPremiumAlert("Agrega al menos un producto.");
      return;
    }

    if (discount > subtotal) {
      showPremiumAlert(
        "El descuento no puede superar el subtotal."
      );
      return;
    }

    if (!isEditing) {
      const methods = initialPaymentLines.map((line) => line.paymentMethod);

      if (new Set(methods).size !== methods.length) {
        showPremiumAlert("No repitas el mismo método en el pago del apartado.");
        return;
      }

      if (
        methods.includes("addi") &&
        methods.includes("sistecredito")
      ) {
        showPremiumAlert(
          "Un apartado solo puede usar una financiera: Addi o Sistecrédito, no las dos."
        );
        return;
      }

      if (initialDeferredLine && hasPromotionItems) {
        showPremiumAlert(
          "Los productos en promoción no se pueden financiar con Addi ni Sistecrédito."
        );
        return;
      }
    }

    if (initialPayment > total) {
      showPremiumAlert(
        isEditing
          ? "El total del apartado no puede quedar por debajo de lo que el cliente ya ha pagado."
          : "El valor entregado no puede superar el total después del descuento."
      );
      return;
    }

    onSubmit({
      items: items.map((item) =>
        item.isManual
          ? {
              isManual: true,
              manualLineId: item.manualLineId,
              productName: item.productName,
              productCode: item.productCode || "",
              size: item.size || "Talla única",
              quantity: item.quantity,
              unitPrice: item.unitPrice,
              costPrice: item.costPrice || 0,
              note: item.manualNote || "",
              pricingMode: "manual",
            }
          : {
              productId: item.productId,
              variantId: item.variantId,
              size: item.size,
              quantity: item.quantity,
              isPromotion: Boolean(item.isPromotion),
              pricingMode: item.isPromotion
                ? "promotion"
                : "normal",
            }
      ),
      customerId: form.customerId,
      customerName: form.customerName,
      customerDocument: normalizeCustomerDocument(form.customerDocument),
      customerPhone: form.customerPhone,
      reservationDays: form.reservationDays,
      initialPayment,
      initialPaymentMethod:
        initialPaymentLines[0]?.paymentMethod || "efectivo",
      initialPayments: initialPaymentLines,
      discount,
      notes: form.notes,
    });
  }

  return (
    <div className="fixed inset-0 z-50 overflow-hidden bg-black/45 p-0 backdrop-blur-sm sm:p-2 lg:p-2.5">
      <section className="mx-auto flex h-[100svh] w-full max-w-[1580px] flex-col overflow-hidden bg-[radial-gradient(circle_at_top_left,_rgba(239,68,68,0.035),_transparent_24%),linear-gradient(180deg,#fafafa_0%,#f6f6f7_100%)] shadow-2xl sm:h-[calc(100svh-1rem)] sm:rounded-[18px] lg:h-[calc(100svh-1.25rem)] lg:rounded-[20px]">
        <header className="flex h-[44px] shrink-0 items-center justify-between border-b border-black/[0.055] bg-white/95 px-3 backdrop-blur-xl sm:h-[46px] sm:px-3.5">
          <div className="flex min-w-0 items-center gap-2">
            <span className="inline-flex h-6 shrink-0 items-center rounded-full bg-red-50 px-2 text-[7px] font-medium uppercase tracking-[0.1em] text-red-600 ring-1 ring-red-100">
              {isEditing ? "Edición" : "Tienda física"}
            </span>

            <h2 className="truncate text-[11px] font-medium tracking-[-0.02em] text-black sm:text-[12px]">
              {isEditing
                ? `Editar ${initialGroup?.groupNumber || "apartado"}`
                : "Crear apartado"}
            </h2>
          </div>

          <button
            type="button"
            onClick={onClose}
            className="flex h-7.5 w-7.5 shrink-0 items-center justify-center rounded-lg border border-black/[0.07] bg-white text-black/45 transition hover:bg-red-50 hover:text-red-600"
            aria-label="Cerrar nuevo apartado"
          >
            <X size={15} />
          </button>
        </header>

        <form
          onSubmit={submit}
          className="grid min-h-0 flex-1 grid-rows-[minmax(0,1fr)_auto] gap-2 overflow-hidden p-2 sm:gap-2 sm:p-2 lg:grid-cols-[minmax(0,1fr)_clamp(330px,25vw,430px)] lg:grid-rows-1 2xl:grid-cols-[minmax(0,1fr)_clamp(390px,24vw,470px)] xl:gap-[clamp(8px,0.65vw,12px)] xl:p-[clamp(8px,0.65vw,12px)]"
        >
          <section className="min-h-0 min-w-0 overflow-y-auto overscroll-contain rounded-[18px] border border-white bg-white/95 p-2.5 shadow-[0_20px_65px_rgba(0,0,0,0.055)] ring-1 ring-black/[0.045] sm:rounded-[22px] sm:p-3 lg:rounded-[24px] xl:p-4">
            <section className="mb-2.5 rounded-[16px] border border-red-100 bg-gradient-to-br from-red-50/80 to-white p-2.5 shadow-[0_8px_24px_rgba(220,38,38,0.045)] sm:rounded-[18px] sm:p-3">
              <div className="grid gap-2 xl:grid-cols-[minmax(160px,0.72fr)_minmax(0,1.8fr)_auto_auto] xl:items-center">
                <div className="flex min-w-0 items-center gap-2.5">
                  <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-red-600 text-white shadow-md shadow-red-600/15">
                    <ScanLine size={17} />
                  </div>

                  <div className="min-w-0">
                    <p className="truncate text-[10px] font-semibold text-black/80 sm:text-[11px]">
                      Escáner de productos
                    </p>
                    <p className="mt-0.5 truncate text-[7.5px] text-black/40 sm:text-[8.5px]">
                      Lector USB o código manual
                    </p>
                  </div>
                </div>

                <label className="relative block min-w-0">
                  <Barcode
                    size={15}
                    className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-red-500"
                  />

                  <input
                    ref={scannerInputRef}
                    value={scannerValue}
                    onChange={(event) => setScannerValue(event.target.value)}
                    onKeyDown={handleScannerKeyDown}
                    autoComplete="off"
                    className="h-[clamp(36px,2.45vw,42px)] w-full rounded-[clamp(10px,0.75vw,13px)] border border-red-100 bg-white pl-9 pr-3 text-[clamp(9px,0.65vw,11px)] outline-none transition placeholder:text-black/30 focus:border-red-500 focus:ring-3 focus:ring-red-600/10"
                    placeholder="Escanea o escribe el código del producto..."
                  />
                </label>

                <button
                  type="button"
                  onClick={submitScannerValue}
                  className="inline-flex h-[clamp(36px,2.45vw,42px)] items-center justify-center gap-1.5 rounded-[clamp(10px,0.75vw,13px)] bg-red-600 px-4 text-[clamp(8px,0.6vw,10px)] font-medium text-white shadow-md shadow-red-600/15 transition hover:bg-red-700"
                >
                  <Plus size={14} />
                  Agregar
                </button>

                <button
                  type="button"
                  onClick={() => setQuickProductOpen(true)}
                  className="inline-flex h-[clamp(36px,2.45vw,42px)] items-center justify-center gap-1.5 rounded-[clamp(10px,0.75vw,13px)] border border-black/[0.08] bg-white px-3 text-[clamp(8px,0.6vw,10px)] font-medium text-black/65 transition hover:border-red-200 hover:bg-red-50 hover:text-red-600"
                >
                  <Plus size={14} />
                  Producto rápido
                </button>
              </div>

              {scannerStatus && (
                <div
                  className={`mt-2 flex items-center gap-1.5 rounded-xl border px-2.5 py-1.5 text-[8px] leading-4 sm:text-[9px] ${
                    scannerStatus.type === "success"
                      ? "border-emerald-100 bg-emerald-50 text-emerald-700"
                      : scannerStatus.type === "info"
                        ? "border-black/[0.06] bg-white text-black/55"
                        : "border-red-100 bg-red-50 text-red-700"
                  }`}
                >
                  {scannerStatus.type === "success" ? (
                    <CheckCircle2 size={12} className="shrink-0" />
                  ) : scannerStatus.type === "info" ? (
                    <ScanLine size={12} className="shrink-0" />
                  ) : (
                    <X size={12} className="shrink-0" />
                  )}
                  <span>{scannerStatus.message}</span>
                </div>
              )}
            </section>

            <div className="grid gap-2 sm:grid-cols-2 xl:grid-cols-[minmax(220px,1.35fr)_minmax(150px,.85fr)_minmax(120px,.65fr)_minmax(135px,.72fr)]">
              <label className="relative block">
                <Search
                  size={13}
                  className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-black/35"
                />

                <input
                  value={search}
                  onChange={(event) => setSearch(event.target.value)}
                  className="h-[clamp(36px,2.4vw,44px)] w-full rounded-[clamp(10px,0.8vw,14px)] border border-black/[0.08] bg-white pl-[clamp(36px,2.4vw,42px)] pr-3 text-[clamp(10px,0.7vw,12px)] outline-none transition placeholder:text-black/35 focus:border-red-600 focus:ring-3 focus:ring-red-600/10"
                  placeholder="Buscar producto, código, categoría o talla..."
                />
              </label>

              <select
                value={categoryFilter}
                onChange={(event) => setCategoryFilter(event.target.value)}
                className="h-[clamp(36px,2.4vw,44px)] rounded-[clamp(10px,0.8vw,14px)] border border-black/[0.08] bg-white px-[clamp(10px,0.8vw,14px)] text-[clamp(10px,0.7vw,12px)] outline-none focus:border-red-600 focus:ring-3 focus:ring-red-600/10"
              >
                <option value="all">Todas las categorías</option>
                {categories.map((category) => (
                  <option key={category.id} value={category.id}>
                    {category.name}
                  </option>
                ))}
              </select>

              <select
                value={sizeFilter}
                onChange={(event) => setSizeFilter(event.target.value)}
                className="h-[clamp(36px,2.4vw,44px)] rounded-[clamp(10px,0.8vw,14px)] border border-black/[0.08] bg-white px-[clamp(10px,0.8vw,14px)] text-[clamp(10px,0.7vw,12px)] outline-none focus:border-red-600 focus:ring-3 focus:ring-red-600/10"
              >
                <option value="all">Todas las tallas</option>
                {availableSizes.map((size) => (
                  <option key={size} value={size}>
                    {size}
                  </option>
                ))}
              </select>

              <select
                value={stockFilter}
                onChange={(event) => setStockFilter(event.target.value)}
                className="h-[clamp(36px,2.4vw,44px)] rounded-[clamp(10px,0.8vw,14px)] border border-black/[0.08] bg-white px-[clamp(10px,0.8vw,14px)] text-[clamp(10px,0.7vw,12px)] outline-none focus:border-red-600 focus:ring-3 focus:ring-red-600/10"
              >
                <option value="available">Disponibles</option>
                <option value="low">Stock bajo</option>
                <option value="empty">Agotados</option>
                <option value="all">Todos</option>
              </select>
            </div>

            <div className="mt-2.5 flex items-center justify-between gap-2">
              <div>
                <p className="text-[clamp(11px,0.78vw,14px)] font-medium">Productos</p>
                <p className="mt-0.5 text-[clamp(8px,0.58vw,10px)] text-black/45">
                  {filteredProducts.length} resultado(s)
                </p>
              </div>

              <div className="rounded-full bg-red-50 px-[clamp(8px,0.7vw,12px)] py-[clamp(4px,0.35vw,6px)] text-[clamp(7.5px,0.55vw,10px)] text-red-600">
                Selecciona para apartar
              </div>
            </div>

            <section className="mt-2.5">
              {filteredProducts.length === 0 ? (
                <div className="rounded-[22px] bg-black/[0.025] p-10 text-center">
                  <PackageSearch size={34} className="mx-auto text-black/30" />
                  <h3 className="mt-4 text-[17px] font-medium">
                    No hay productos para mostrar
                  </h3>
                  <p className="mt-2 text-[13px] text-black/45">
                    Ajusta los filtros o revisa el inventario.
                  </p>
                </div>
              ) : (
                <div
                  className="grid gap-[clamp(8px,0.65vw,12px)]"
                  style={{
                    gridTemplateColumns:
                      "repeat(auto-fit, minmax(min(100%, clamp(145px, 10.5vw, 205px)), 1fr))",
                  }}
                >
                  {filteredProducts.map((product) => (
                    <ManualProductCard
                      key={product.id}
                      product={product}
                      promotionSettings={promotionSettings}
                      onAdd={() => openProduct(product)}
                    />
                  ))}
                </div>
              )}
            </section>
          </section>

          <aside className="min-h-0 max-h-[48svh] overflow-hidden rounded-[18px] bg-white shadow-[0_18px_55px_rgba(0,0,0,0.07)] ring-1 ring-black/[0.07] sm:rounded-[22px] lg:max-h-none lg:rounded-[22px]">
            <div className="grid h-full min-h-0 grid-rows-[auto_minmax(0,1fr)_auto]">
              <div className="flex items-center justify-between border-b border-black/[0.06] px-3.5 py-2.5 sm:px-4 sm:py-3">
                <div>
                  <h3 className="text-[clamp(13px,0.9vw,16px)] font-medium">Apartado actual</h3>
                  <p className="mt-0.5 text-[clamp(9px,0.62vw,11px)] text-black/45">
                    {totalItems} unidad(es) · {items.length} línea(s)
                  </p>
                </div>

                {items.length > 0 && (
                  <button
                    type="button"
                    onClick={() => setItems([])}
                    className="rounded-xl px-3 py-2 text-[11px] text-red-600 transition hover:bg-red-50"
                  >
                    Vaciar
                  </button>
                )}
              </div>

              <div className="min-h-0 overflow-hidden px-3 py-2.5 sm:px-3.5 lg:px-4">
                <div className="grid h-full min-h-0 grid-rows-[minmax(58px,1fr)_auto] gap-2">
                  <section className="min-h-0 overflow-y-auto overscroll-contain rounded-[13px] bg-black/[0.018] p-1.5 ring-1 ring-black/[0.045]">
                    {items.length === 0 ? (
                      <div className="flex min-h-[56px] items-center justify-center gap-2 rounded-[10px] bg-white px-2.5 py-1.5">
                        <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-black/[0.03]">
                          <ShoppingBag size={15} className="text-black/25" />
                        </div>

                        <div className="min-w-0">
                          <p className="text-[9px] font-medium">
                            Apartado vacío
                          </p>
                          <p className="mt-0.5 text-[7.5px] leading-3.5 text-black/42">
                            Selecciona productos y tallas.
                          </p>
                        </div>
                      </div>
                    ) : (
                      <div className="space-y-1.5">
                        {items.map((item) => (
                          <ManualCartItem
                            key={item.key}
                            item={item}
                            onUpdateQuantity={updateItemQuantity}
                            onRemove={removeItem}
                          />
                        ))}
                      </div>
                    )}
                  </section>

                  <section className="rounded-[13px] border border-black/[0.055] bg-white p-2.5">
                    <div className="grid gap-1.5">
                      <label className="block">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-[clamp(8px,0.58vw,10px)] font-medium text-black/55">
                            Cliente por cédula
                          </span>

                          {customerLookup.status === "found" && (
                            <span className="inline-flex items-center gap-1 text-[7px] font-medium text-emerald-600">
                              <CheckCircle2 size={9} />
                              Encontrado
                            </span>
                          )}
                        </div>

                        <div className="relative mt-1">
                          <Search
                            size={12}
                            className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-black/32"
                          />

                          <input
                            value={form.customerDocument}
                            onChange={(event) =>
                              handleCustomerDocumentChange(event.target.value)
                            }
                            inputMode="numeric"
                            autoComplete="off"
                            className="h-[clamp(32px,2.3vw,40px)] w-full rounded-[clamp(8px,0.6vw,11px)] border border-black/[0.08] pl-[clamp(32px,2.3vw,38px)] pr-3 text-[clamp(9px,0.65vw,11px)] outline-none focus:border-red-600 focus:ring-3 focus:ring-red-600/10"
                            placeholder="Cédula del cliente"
                          />
                        </div>
                      </label>

                      {form.customerDocument &&
                        customerLookup.status === "searching" && (
                          <div className="flex items-center gap-1.5 rounded-lg bg-red-50 px-2 py-1.5 text-[7.5px] text-red-600">
                            <span className="h-2.5 w-2.5 animate-spin rounded-full border-2 border-red-200 border-t-red-600" />
                            Verificando...
                          </div>
                        )}

                      {form.customerDocument &&
                        customerLookup.status === "found" && (
                          <div className="flex items-center justify-between gap-2 rounded-lg bg-emerald-50/75 px-2 py-1.5">
                            <div className="min-w-0">
                              <p className="truncate text-[8.5px] font-medium text-black">
                                {form.customerName || "Cliente registrado"}
                              </p>
                              <p className="mt-0.5 truncate text-[7px] text-black/42">
                                {form.customerPhone || "Sin teléfono"}
                              </p>
                            </div>

                            <CheckCircle2
                              size={12}
                              className="shrink-0 text-emerald-600"
                            />
                          </div>
                        )}

                      {form.customerDocument &&
                        customerLookup.status === "not-found" && (
                          <div className="rounded-lg border border-orange-100 bg-orange-50/55 p-2">
                            <p className="text-[7.5px] font-medium text-orange-700">
                              Cliente nuevo
                            </p>

                            <div className="mt-1.5 grid grid-cols-2 gap-1.5 lg:grid-cols-1 xl:grid-cols-2">
                              <input
                                value={form.customerName}
                                onChange={(event) =>
                                  setForm((current) => ({
                                    ...current,
                                    customerName: event.target.value,
                                  }))
                                }
                                className="h-7 rounded-md border border-black/[0.08] bg-white px-2 text-[8px] outline-none placeholder:text-black/35 focus:border-red-600"
                                placeholder="Nombre *"
                              />

                              <input
                                value={form.customerPhone}
                                onChange={(event) =>
                                  setForm((current) => ({
                                    ...current,
                                    customerPhone: event.target.value
                                      .replace(/\D/g, "")
                                      .slice(0, 15),
                                  }))
                                }
                                inputMode="tel"
                                className="h-7 rounded-md border border-black/[0.08] bg-white px-2 text-[8px] outline-none placeholder:text-black/35 focus:border-red-600"
                                placeholder="Teléfono"
                              />
                            </div>
                          </div>
                        )}

                      {form.customerDocument &&
                        customerLookup.status === "error" && (
                          <div className="rounded-lg bg-red-50 px-2 py-1.5 text-[7.5px] text-red-700">
                            No se pudo verificar la cédula.
                          </div>
                        )}

                      <div className="grid grid-cols-2 gap-1.5">
                        <Input
                          label="Días"
                          type="number"
                          min="1"
                          max="365"
                          value={form.reservationDays}
                          onChange={(value) =>
                            setForm((current) => ({
                              ...current,
                              reservationDays: value,
                            }))
                          }
                          compact
                        />

                        <MoneyInput
                          label="Descuento"
                          value={form.discount}
                          onChange={(value) =>
                            setForm((current) => ({
                              ...current,
                              discount: value,
                            }))
                          }
                          compact
                        />
                      </div>

                      {!isEditing ? (
                        <div className="space-y-1.5">
                          {form.initialPayments.map((line, index) => (
                            <div
                              key={index}
                              className="grid grid-cols-[1fr_1fr_auto] items-end gap-1.5"
                            >
                              <Select
                                label={index === 0 ? "Método" : `Método ${index + 1}`}
                                value={line.paymentMethod}
                                onChange={(value) =>
                                  updateInitialPaymentLine(index, "paymentMethod", value)
                                }
                                allowDeferred={!hasPromotionItems}
                                compact
                              />

                              <MoneyInput
                                label={index === 0 ? "Valor entregado" : "Valor"}
                                value={line.amount}
                                onChange={(value) =>
                                  updateInitialPaymentLine(index, "amount", value)
                                }
                                compact
                              />

                              <button
                                type="button"
                                onClick={() => removeInitialPaymentLine(index)}
                                disabled={form.initialPayments.length <= 1}
                                title="Quitar método"
                                className="mb-px inline-flex h-[clamp(28px,2vw,34px)] w-[clamp(28px,2vw,34px)] items-center justify-center rounded-[clamp(6px,0.5vw,9px)] border border-black/[0.08] text-[11px] text-black/45 transition hover:border-red-200 hover:text-red-600 disabled:opacity-30"
                              >
                                ×
                              </button>
                            </div>
                          ))}

                          {form.initialPayments.length < 4 && (
                            <button
                              type="button"
                              onClick={addInitialPaymentLine}
                              className="text-[clamp(7.5px,0.55vw,10px)] font-medium text-red-600 hover:text-red-700"
                            >
                              + Pago mixto (otro método)
                            </button>
                          )}
                        </div>
                      ) : (
                        <ReadOnlyCompactField
                          label="Ya pagado"
                          value={formatCurrency(initialPayment)}
                          success
                        />
                      )}

                      {!isEditing && initialPayment > 0 && (
                        <div className="rounded-lg border border-amber-100 bg-amber-50 px-2.5 py-2 text-[7.5px] leading-3.5 text-amber-900/70">
                          El valor entregado se guarda como abono del apartado. No se suma a Caja hasta finalizar la venta.
                          {initialDeferredLine && (
                            <>
                              {" "}
                              Los {formatCurrency(initialDeferredLine.amount)} con{" "}
                              {initialDeferredLine.paymentMethod === "addi" ? "Addi" : "Sistecrédito"}{" "}
                              aparecerán en Financiaciones como apartado.
                            </>
                          )}
                        </div>
                      )}

                      <Input
                        label="Notas"
                        value={form.notes}
                        onChange={(value) =>
                          setForm((current) => ({
                            ...current,
                            notes: value,
                          }))
                        }
                        compact
                      />
                    </div>
                  </section>
                </div>
              </div>

              <div className="border-t border-black/[0.06] bg-white px-3.5 py-2.5 sm:px-4">
                <div className="space-y-[clamp(4px,0.35vw,7px)] text-[clamp(9px,0.65vw,11px)]">
                  <div className="flex justify-between gap-4">
                    <span className="text-black/50">Subtotal</span>
                    <span>{formatCurrency(subtotal)}</span>
                  </div>

                  {discount > 0 && (
                    <div className="flex justify-between gap-4">
                      <span className="text-black/50">Descuento</span>
                      <span className="text-red-600">
                        -{formatCurrency(discount)}
                      </span>
                    </div>
                  )}

                  <div className="flex justify-between gap-4 font-medium">
                    <span className="text-black/60">Total</span>
                    <span>{formatCurrency(total)}</span>
                  </div>

                  <div className="flex justify-between gap-4">
                    <span className="text-black/50">
                      {isEditing ? "Ya pagado" : "Valor entregado"}
                    </span>
                    <span className="text-emerald-600">
                      {formatCurrency(initialPayment)}
                    </span>
                  </div>

                  <div className="flex items-end justify-between gap-3 border-t border-black/[0.07] pt-2">
                    <div>
                      <p className="text-[8px] text-black/45 sm:text-[9px]">
                        Saldo pendiente
                      </p>

                      <p className="mt-0.5 text-[clamp(18px,1.45vw,26px)] font-medium tracking-[-0.05em] text-red-600">
                        {formatCurrency(balance)}
                      </p>
                    </div>

                    <span className="rounded-full bg-red-50 px-2.5 py-1 text-[8px] text-red-600">
                      {form.reservationDays || 0} día(s)
                    </span>
                  </div>
                </div>

                <button
                  type="submit"
                  disabled={processing || items.length === 0}
                  className="mt-[clamp(10px,0.75vw,14px)] inline-flex h-[clamp(38px,2.7vw,46px)] w-full items-center justify-center gap-2 rounded-[clamp(10px,0.75vw,14px)] bg-red-600 px-4 text-[clamp(10px,0.72vw,12px)] font-medium text-white shadow-md shadow-red-600/15 transition hover:bg-red-700 disabled:cursor-not-allowed disabled:bg-black/15 disabled:shadow-none"
                >
                  <ShoppingBag size={17} />
                  {processing
                    ? isEditing
                      ? "Guardando cambios..."
                      : "Creando apartado..."
                    : isEditing
                      ? "Guardar cambios"
                      : "Crear apartado manual"}
                </button>
              </div>
            </div>
          </aside>
        </form>
      </section>

      {quickProductOpen && (
        <QuickReservationProductModal
          isAdmin={isAdmin}
          onClose={() => setQuickProductOpen(false)}
          onAdd={addQuickReservationProduct}
        />
      )}

      {variantProduct && (
        <ManualVariantSelectorModal
          product={variantProduct}
          onClose={() => setVariantProduct(null)}
          getAvailableStock={(variant) =>
            getEditAvailableStock(
              variantProduct,
              variant,
              false
            )
          }
          onSelect={(variant) => {
            addToCart(
              variantProduct,
              variant,
              false
            );

            setScannerStatus({
              type: "success",
              message: `${variantProduct.name} · ${variant.size} agregado al apartado`,
            });

            window.setTimeout(() => {
              scannerInputRef.current?.focus();
            }, 30);
          }}
        />
      )}
    </div>
  );
}

function ManualProductCard({ product, promotionSettings, onAdd }) {
  const stock = getManualTotalStock(product);
  const variants = getManualAvailableVariants(product);
  const coverImage = getProductCoverImage(product);
  const stockStatus = getManualStockStatus(stock);
  const promotion = getEffectiveProductPromotion(
    product,
    promotionSettings
  );

  return (
    <article className="group min-w-0 w-full overflow-hidden rounded-[clamp(13px,0.9vw,18px)] bg-white shadow-[0_8px_22px_rgba(0,0,0,0.028)] ring-1 ring-black/[0.06] transition hover:-translate-y-0.5 hover:shadow-[0_16px_38px_rgba(0,0,0,0.055)]">
      <button
        type="button"
        onClick={onAdd}
        disabled={stock <= 0 || promotion.active}
        className="block w-full text-left disabled:cursor-not-allowed"
      >
        <div className="relative aspect-[1.12/1] overflow-hidden bg-black/[0.025]">
          {coverImage.url ? (
            <ProductImage image={coverImage} alt={product.name} className="h-full w-full" imgClassName="h-full w-full object-cover transition duration-500 group-hover:scale-105" />
          ) : (
            <div className="flex h-full w-full items-center justify-center">
              <Camera size={28} className="text-black/25" />
            </div>
          )}

          <div className="absolute left-1.5 top-1.5 flex flex-wrap gap-1">
            {promotion.active && (
              <span className="rounded-full bg-amber-400 px-1.5 py-0.5 text-[6.5px] font-medium text-black sm:text-[7px]">
                PROMO -{promotion.percentage}% · NO APARTABLE
              </span>
            )}
            <span
              className={`rounded-full px-1.5 py-0.5 text-[6.5px] font-medium sm:text-[7px] ${stockStatus.badgeClass}`}
            >
              {stockStatus.label}
            </span>
          </div>

          <span className="absolute bottom-1.5 right-1.5 rounded-full bg-black/75 px-1.5 py-0.5 text-[6.5px] text-white backdrop-blur sm:text-[7px]">
            {variants.length} talla(s)
          </span>
        </div>

        <div className="p-[clamp(8px,0.7vw,12px)]">
          <p className="truncate text-[clamp(7.5px,0.52vw,10px)] leading-[1.35] text-black/45">
            {product.code || "Sin código"} ·{" "}
            {product.categoryName || "Sin categoría"}
          </p>

          <h3 className="mt-[clamp(2px,0.2vw,4px)] truncate text-[clamp(10px,0.72vw,13px)] font-medium leading-[1.35]">
            {product.name}
          </h3>

          <div className="mt-1.5 flex min-h-[20px] flex-wrap gap-0.5">
            {variants.slice(0, 4).map((variant) => (
              <span
                key={variant.id}
                className="rounded-full bg-black/[0.035] px-1.5 py-0.5 text-[7px] leading-3 text-black/60"
              >
                {variant.size}
              </span>
            ))}

            {variants.length > 4 && (
              <span className="rounded-full bg-red-50 px-1.5 py-0.5 text-[7px] leading-3 text-red-600">
                +{variants.length - 4}
              </span>
            )}
          </div>

          <div className="mt-2 flex items-end justify-between gap-1.5">
            <div>
              <p className="text-[clamp(11px,0.8vw,15px)] font-medium tracking-[-0.035em]">
                {formatCurrency(
                  promotion.active
                    ? promotion.price
                    : product.salePrice
                )}
              </p>

              <p className={`mt-0.5 text-[clamp(7.5px,0.52vw,10px)] ${stockStatus.stockClass}`}>
                {stock} unidad(es)
              </p>
            </div>

            <span className="inline-flex h-[clamp(28px,2vw,36px)] shrink-0 items-center gap-1 rounded-[clamp(8px,0.6vw,10px)] bg-red-600 px-[clamp(8px,0.7vw,12px)] text-[clamp(7.5px,0.55vw,10px)] font-medium text-white shadow-md shadow-red-600/10">
              <Plus size={13} />
              Agregar
            </span>
          </div>
        </div>
      </button>
    </article>
  );
}

function ManualCartItem({
  item,
  onUpdateQuantity,
  onRemove,
}) {
  const coverImage = item.isManual
    ? { url: "" }
    : getProductCoverImage(item.product);
  const subtotal =
    Number(item.unitPrice || 0) * Number(item.quantity || 0);

  return (
    <article className="rounded-[10px] border border-black/[0.06] bg-white p-1.5">
      <div className="flex gap-2">
        <div className="flex h-9 w-9 shrink-0 items-center justify-center overflow-hidden rounded-lg bg-black/[0.025]">
          {coverImage.url ? (
            <ProductImage image={coverImage} alt={item.productName} className="h-full w-full" imgClassName="h-full w-full object-cover" />
          ) : (
            <Camera size={19} className="text-black/25" />
          )}
        </div>

        <div className="min-w-0 flex-1">
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0">
              <h3 className="truncate text-[9px] font-medium">
                {item.productName}
              </h3>

              <p className="mt-0.5 truncate text-[7px] text-black/45">
                {item.isManual
                  ? `Apartado rápido · Talla ${item.size}`
                  : `${item.productCode || "Sin código"} · Talla ${item.size}${
                      item.isPromotion ? " · PROMO" : ""
                    }`}
              </p>

              {item.isManual && (
                <span className="mt-1 inline-flex rounded-full bg-black/[0.045] px-1.5 py-0.5 text-[6.5px] font-medium text-black/55">
                  SIN INVENTARIO
                </span>
              )}
            </div>

            <button
              type="button"
              onClick={() => onRemove(item.key)}
              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-red-600 transition hover:bg-red-50"
            >
              <Trash2 size={13} />
            </button>
          </div>

          <div className="mt-2 flex items-center justify-between gap-2">
            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={() =>
                  onUpdateQuantity(item.key, item.quantity - 1)
                }
                disabled={item.quantity <= 1}
                className="flex h-7 w-7 items-center justify-center rounded-lg border border-black/[0.08] disabled:opacity-35"
              >
                <Minus size={12} />
              </button>

              <input
                type="text"
                inputMode="numeric"
                value={item.quantity}
                onChange={(event) =>
                  onUpdateQuantity(item.key, event.target.value)
                }
                className="h-7 w-10 rounded-lg border border-black/[0.08] text-center text-[11px] outline-none focus:border-red-600"
              />

              <button
                type="button"
                onClick={() =>
                  onUpdateQuantity(item.key, item.quantity + 1)
                }
                disabled={
                  !item.isManual &&
                  item.quantity >= Number(item.stock || 0)
                }
                className="flex h-7 w-7 items-center justify-center rounded-lg border border-black/[0.08] disabled:opacity-35"
              >
                <Plus size={12} />
              </button>
            </div>

            <p className="text-[9.5px] font-medium">
              {formatCurrency(subtotal)}
            </p>
          </div>
        </div>
      </div>
    </article>
  );
}

function QuickReservationProductModal({
  isAdmin = false,
  onClose,
  onAdd,
}) {
  const [form, setForm] =
    useState(emptyQuickReservationProduct);

  function update(field, value) {
    setForm((current) => ({
      ...current,
      [field]:
        field === "unitPrice" ||
        field === "costPrice"
          ? formatMoneyInput(value)
          : value,
    }));
  }

  function submit(event) {
    event.preventDefault();

    const added = onAdd(form);

    if (added) {
      setForm(emptyQuickReservationProduct);
    }
  }

  return (
    <div className="fixed inset-0 z-[80] flex items-end justify-center bg-black/35 p-0 backdrop-blur-sm sm:items-center sm:p-4">
      <section className="max-h-[92svh] w-full overflow-hidden rounded-t-[24px] bg-white shadow-2xl sm:max-w-[520px] sm:rounded-[24px]">
        <div className="flex items-center justify-between border-b border-black/[0.06] px-4 py-3.5 sm:px-5">
          <div>
            <p className="text-[9px] font-medium uppercase tracking-[0.1em] text-red-600">
              Apartado rápido
            </p>
            <h2 className="mt-1 text-[17px] font-medium tracking-[-0.03em]">
              Producto sin inventario
            </h2>
            <p className="mt-1 text-[9px] text-black/42">
              Quedará dentro del apartado, pero no modifica inventario ni catálogo.
            </p>
          </div>

          <button
            type="button"
            onClick={onClose}
            className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-black/[0.07] bg-white text-black/50 transition hover:bg-black/[0.025]"
          >
            <X size={17} />
          </button>
        </div>

        <form
          onSubmit={submit}
          className="max-h-[calc(92svh-78px)] overflow-y-auto p-4 sm:p-5"
        >
          <div className="grid gap-3">
            <label>
              <span className="text-[10px] font-medium text-black/55">
                Nombre del producto *
              </span>
              <input
                value={form.productName}
                onChange={(event) =>
                  update("productName", event.target.value)
                }
                className="mt-1 h-10 w-full rounded-xl border border-black/[0.08] px-3 text-[11px] outline-none focus:border-red-600 focus:ring-4 focus:ring-red-600/10"
                placeholder="Ej. Buzo oversize nuevo"
                autoFocus
              />
            </label>

            <div className="grid grid-cols-2 gap-2">
              <label>
                <span className="text-[10px] font-medium text-black/55">
                  Código opcional
                </span>
                <input
                  value={form.productCode}
                  onChange={(event) =>
                    update("productCode", event.target.value)
                  }
                  className="mt-1 h-10 w-full rounded-xl border border-black/[0.08] px-3 text-[11px] outline-none focus:border-red-600"
                  placeholder="Sin código"
                />
              </label>

              <label>
                <span className="text-[10px] font-medium text-black/55">
                  Talla
                </span>
                <input
                  value={form.size}
                  onChange={(event) =>
                    update("size", event.target.value)
                  }
                  className="mt-1 h-10 w-full rounded-xl border border-black/[0.08] px-3 text-[11px] outline-none focus:border-red-600"
                  placeholder="M, 32, única..."
                />
              </label>
            </div>

            <div
              className={`grid gap-2 ${
                isAdmin ? "grid-cols-3" : "grid-cols-2"
              }`}
            >
              <label>
                <span className="text-[10px] font-medium text-black/55">
                  Cantidad *
                </span>
                <input
                  type="text"
                  inputMode="numeric"
                  value={form.quantity}
                  onChange={(event) =>
                    update(
                      "quantity",
                      event.target.value.replace(/\D/g, "")
                    )
                  }
                  className="mt-1 h-10 w-full rounded-xl border border-black/[0.08] px-3 text-[11px] outline-none focus:border-red-600"
                />
              </label>

              <label>
                <span className="text-[10px] font-medium text-black/55">
                  Precio venta *
                </span>
                <input
                  type="text"
                  inputMode="numeric"
                  value={form.unitPrice}
                  onChange={(event) =>
                    update("unitPrice", event.target.value)
                  }
                  className="mt-1 h-10 w-full rounded-xl border border-black/[0.08] px-3 text-[11px] outline-none focus:border-red-600"
                  placeholder="$ 0"
                />
              </label>

              {isAdmin && (
                <label>
                  <span className="text-[10px] font-medium text-black/55">
                    Costo
                  </span>
                  <input
                    type="text"
                    inputMode="numeric"
                    value={form.costPrice}
                    onChange={(event) =>
                      update("costPrice", event.target.value)
                    }
                    className="mt-1 h-10 w-full rounded-xl border border-black/[0.08] px-3 text-[11px] outline-none focus:border-red-600"
                    placeholder="$ 0"
                  />
                </label>
              )}
            </div>

            <label>
              <span className="text-[10px] font-medium text-black/55">
                Nota opcional
              </span>
              <input
                value={form.note}
                onChange={(event) =>
                  update("note", event.target.value)
                }
                className="mt-1 h-10 w-full rounded-xl border border-black/[0.08] px-3 text-[11px] outline-none focus:border-red-600"
                placeholder="Ej. llegó hoy y aún no está cargado"
              />
            </label>
          </div>

          <div className="mt-4 rounded-xl bg-[#fafafa] px-3 py-2.5 text-[9px] leading-4 text-black/45 ring-1 ring-black/[0.05]">
            El producto quedará registrado en el apartado y en la venta final. No crea automáticamente el producto ni reserva existencias.
          </div>

          <button
            type="submit"
            className="mt-4 inline-flex h-11 w-full items-center justify-center gap-2 rounded-xl bg-red-600 text-[11px] font-medium text-white shadow-lg shadow-red-600/15 transition hover:bg-red-700"
          >
            <Plus size={15} />
            Agregar al apartado
          </button>
        </form>
      </section>
    </div>
  );
}

function ManualVariantSelectorModal({
  product,
  onClose,
  onSelect,
  getAvailableStock = null,
}) {
  const variants = normalizeManualVariants(
    product
  ).filter((variant) => {
    const available =
      typeof getAvailableStock === "function"
        ? getAvailableStock(variant)
        : Number(variant.stock || 0);

    return available > 0;
  });
  const coverImage = getProductCoverImage(product);

  return (
    <div className="fixed inset-0 z-[70] flex items-end justify-center bg-black/45 p-0 backdrop-blur-sm sm:items-center sm:px-4 sm:py-5">
      <section className="max-h-[88svh] w-full overflow-hidden rounded-t-[22px] bg-white shadow-2xl sm:max-w-[460px] sm:rounded-[24px]">
        <div className="flex items-start justify-between border-b border-black/[0.06] px-5 py-4">
          <div>
            <p className="text-[12px] text-red-600">Seleccionar variante</p>
            <h2 className="mt-1 text-[19px] font-medium">{product.name}</h2>
          </div>

          <button
            type="button"
            onClick={onClose}
            className="flex h-9 w-9 items-center justify-center rounded-xl bg-black/[0.035]"
          >
            <X size={18} />
          </button>
        </div>

        <div className="max-h-[calc(88svh-68px)] overflow-y-auto p-4 sm:p-5">
          <div className="flex items-center gap-3 rounded-[16px] bg-black/[0.025] p-2.5 sm:p-3">
            <div className="flex h-16 w-16 items-center justify-center overflow-hidden rounded-2xl bg-white">
              {coverImage.url ? (
                <ProductImage image={coverImage} alt={product.name} className="h-full w-full" imgClassName="h-full w-full object-cover" />
              ) : (
                <Camera size={22} className="text-black/25" />
              )}
            </div>

            <div>
              <p className="text-[12px] text-black/45">
                {product.code || "Sin código"}
              </p>

              <p className="mt-1 text-[18px] font-medium">
                {formatCurrency(product.salePrice)}
              </p>
            </div>
          </div>

          <p className="mt-5 text-[13px] font-medium">
            ¿Qué talla deseas agregar?
          </p>

          <div className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-3">
            {variants.map((variant) => (
              <button
                key={variant.id}
                type="button"
                onClick={() => onSelect(variant)}
                className="rounded-2xl border border-black/[0.08] bg-white px-3 py-3 text-left transition hover:border-red-400 hover:bg-red-50"
              >
                <p className="text-[14px] font-medium">{variant.size}</p>
                <p className="mt-1 text-[11px] text-emerald-600">
                  {typeof getAvailableStock === "function"
                    ? getAvailableStock(variant)
                    : variant.stock} disponible(s)
                </p>
              </button>
            ))}
          </div>
        </div>
      </section>
    </div>
  );
}

function SettingsModal({
  currentDays,
  processing,
  onClose,
  onSave,
}) {
  const [days, setDays] = useState(String(currentDays || 7));

  return (
    <ModalShell
      title="Configuración de apartados"
      subtitle="Define los días predeterminados para nuevos apartados."
      onClose={onClose}
    >
      <Input
        label="Días por defecto"
        type="number"
        min="1"
        max="365"
        value={days}
        onChange={setDays}
      />

      <button
        type="button"
        onClick={() => onSave(days)}
        disabled={processing}
        className="mt-4 h-11 w-full rounded-2xl bg-red-600 text-[13px] font-medium text-white"
      >
        Guardar configuración
      </button>
    </ModalShell>
  );
}

function PaymentModal({
  group,
  form,
  processing,
  onClose,
  onSubmit,
  onChange,
}) {
  const balance = Math.max(Number(group.balanceDue || 0), 0);
  const hasPromotion = Array.isArray(group?.lines)
    ? group.lines.some((line) => Boolean(line?.isPromotion))
    : false;

  return (
    <ModalShell
      title={`Registrar abono · ${group.groupNumber}`}
      subtitle={`Saldo pendiente: ${formatCurrency(balance)}`}
      onClose={onClose}
    >
      <form onSubmit={onSubmit} className="space-y-3">
        <Input
          label="Valor del abono"
          type="number"
          min="1"
          max={balance}
          value={form.amount}
          onChange={(value) => onChange("amount", value)}
        />

        <Select
          label="Método de pago"
          value={form.paymentMethod}
          onChange={(value) => onChange("paymentMethod", value)}
          allowDeferred={!hasPromotion}
        />

        <Input
          label="Notas"
          value={form.notes}
          onChange={(value) => onChange("notes", value)}
        />

        <div className="rounded-xl border border-amber-100 bg-amber-50 px-3 py-2.5 text-[9px] leading-4 text-amber-900/75">
          {["addi", "sistecredito"].includes(form.paymentMethod)
            ? `Este valor queda financiado por ${form.paymentMethod === "addi" ? "Addi" : "Sistecrédito"} y aparecerá en Financiaciones como apartado. Se confirma el recibido cuando el apartado se convierta en venta.`
            : "Este abono queda registrado dentro del apartado, pero no entra a Caja ni a las ventas del día hasta que finalices la venta."}
        </div>

        <button
          type="submit"
          disabled={processing}
          className="h-11 w-full rounded-2xl bg-emerald-600 text-[13px] font-medium text-white"
        >
          Registrar abono
        </button>
      </form>
    </ModalShell>
  );
}

function SaleModal({
  group,
  form,
  processing,
  onClose,
  onSubmit,
  onChange,
}) {
  const total = Number(group.subtotal || 0);
  const paid = Number(group.amountPaid || 0);
  const balance = Math.max(
    Number(group.balanceDue ?? total - paid),
    0
  );
  const hasPromotion = Array.isArray(group?.lines)
    ? group.lines.some((line) => Boolean(line?.isPromotion))
    : false;

  return (
    <ModalShell
      title={`Finalizar venta · ${group.groupNumber}`}
      subtitle="Al finalizar, Caja reconocerá una sola vez los abonos acumulados y el pago final."
      onClose={onClose}
    >
      <div className="space-y-2 rounded-[22px] bg-black/[0.025] p-4">
        <InfoRow label="Total" value={formatCurrency(total)} />

        <InfoRow
          label="Pagado"
          value={formatCurrency(paid)}
          valueClass="text-emerald-600"
        />

        <InfoRow
          label="Saldo a cobrar"
          value={formatCurrency(balance)}
          valueClass="text-red-600"
        />
      </div>

      <form onSubmit={onSubmit} className="mt-4 space-y-3">
        <Select
          label="Método del pago final"
          value={form.paymentMethod}
          onChange={(value) => onChange("paymentMethod", value)}
          allowDeferred={!hasPromotion}
        />

        {hasPromotion && (
          <div className="rounded-xl border border-red-100 bg-red-50 px-3 py-2.5 text-[10px] leading-4 text-red-700">
            Este apartado histórico contiene una promoción. Debe finalizarse con un método de pago inmediato; Addi y Sistecrédito no aplican.
          </div>
        )}

        {["addi", "sistecredito"].includes(form.paymentMethod) &&
          balance > 0 && (
            <div className="rounded-xl border border-amber-100 bg-amber-50 px-3 py-2.5 text-[10px] leading-4 text-amber-800">
              El saldo de {formatCurrency(balance)} quedará pendiente de desembolso por {form.paymentMethod === "addi" ? "Addi" : "Sistecrédito"}. Se reconocerá en caja cuando confirmes que el dinero fue recibido.
            </div>
          )}

        <Input
          label="Notas"
          value={form.notes}
          onChange={(value) => onChange("notes", value)}
        />

        <button
          type="submit"
          disabled={processing}
          className="h-11 w-full rounded-2xl bg-red-600 text-[13px] font-medium text-white"
        >
          Confirmar venta
        </button>
      </form>
    </ModalShell>
  );
}

function ModalShell({
  title,
  subtitle,
  onClose,
  children,
  maxWidth = "max-w-[520px]",
}) {
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 px-4 py-6 backdrop-blur-sm">
      <section
        className={`max-h-[92vh] w-full overflow-y-auto rounded-[28px] bg-white p-5 shadow-2xl ${maxWidth}`}
      >
        <div className="mb-5 flex items-start justify-between gap-4">
          <div>
            <h2 className="text-[19px] font-medium text-red-600">
              {title}
            </h2>

            <p className="mt-1 text-[12px] text-black/45">
              {subtitle}
            </p>
          </div>

          <button
            type="button"
            onClick={onClose}
            className="flex h-9 w-9 items-center justify-center rounded-xl hover:bg-red-50 hover:text-red-600"
          >
            <X size={18} />
          </button>
        </div>

        {children}
      </section>
    </div>
  );
}

function EmptyState({ text }) {
  return (
    <div className="rounded-[22px] bg-black/[0.025] p-8 text-center">
      <FileClock size={26} className="mx-auto text-black/30" />
      <p className="mt-3 text-[13px] text-black/50">{text}</p>
    </div>
  );
}

function InfoRow({
  label,
  value,
  valueClass = "text-black",
}) {
  return (
    <div className="flex items-center justify-between gap-4 text-[11px]">
      <span className="text-black/45">{label}</span>
      <strong className={`font-medium ${valueClass}`}>
        {value}
      </strong>
    </div>
  );
}

function Input({
  label,
  value,
  onChange,
  type = "text",
  min,
  max,
  compact = false,
}) {
  return (
    <label className="block">
      <span
        className={
          compact
            ? "text-[clamp(7px,0.52vw,9px)] font-medium text-black/55"
            : "text-[11px] font-medium text-black/60"
        }
      >
        {label}
      </span>

      <input
        type={type === "number" ? "text" : type}
        inputMode={type === "number" ? "numeric" : undefined}
        min={min}
        max={max}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        className={
          compact
            ? "mt-0.5 h-[clamp(28px,2vw,34px)] w-full rounded-[clamp(6px,0.5vw,9px)] border border-black/[0.08] px-[clamp(8px,0.6vw,10px)] text-[clamp(8px,0.58vw,10px)] outline-none focus:border-red-600 focus:ring-2 focus:ring-red-600/10"
            : "mt-1.5 h-10 w-full rounded-xl border border-black/[0.08] px-3 text-[11px] outline-none focus:border-red-600 focus:ring-4 focus:ring-red-600/10 sm:rounded-2xl"
        }
      />
    </label>
  );
}


function MoneyInput({
  label,
  value,
  onChange,
  compact = false,
}) {
  return (
    <label className="block">
      <span
        className={
          compact
            ? "text-[clamp(7px,0.52vw,9px)] font-medium text-black/55"
            : "text-[11px] font-medium text-black/60"
        }
      >
        {label}
      </span>

      <input
        type="text"
        inputMode="numeric"
        value={value}
        onChange={(event) =>
          onChange(
            formatMoneyInput(
              event.target.value
            )
          )
        }
        className={
          compact
            ? "mt-0.5 h-[clamp(28px,2vw,34px)] w-full rounded-[clamp(6px,0.5vw,9px)] border border-black/[0.08] px-[clamp(8px,0.6vw,10px)] text-[clamp(8px,0.58vw,10px)] outline-none focus:border-red-600 focus:ring-2 focus:ring-red-600/10"
            : "mt-1.5 h-10 w-full rounded-xl border border-black/[0.08] px-3 text-[11px] outline-none focus:border-red-600 focus:ring-4 focus:ring-red-600/10 sm:rounded-2xl"
        }
        placeholder="$ 0"
      />
    </label>
  );
}

function ReadOnlyCompactField({
  label,
  value,
  success = false,
}) {
  return (
    <div>
      <span className="text-[clamp(7px,0.52vw,9px)] font-medium text-black/55">
        {label}
      </span>

      <div
        className={`mt-0.5 flex h-[clamp(28px,2vw,34px)] items-center rounded-[clamp(6px,0.5vw,9px)] border px-[clamp(8px,0.6vw,10px)] text-[clamp(8px,0.58vw,10px)] font-medium ${
          success
            ? "border-emerald-100 bg-emerald-50/70 text-emerald-700"
            : "border-black/[0.06] bg-black/[0.025] text-black/60"
        }`}
      >
        {value}
      </div>
    </div>
  );
}

function Select({
  label,
  value,
  onChange,
  compact = false,
  allowDeferred = false,
}) {
  return (
    <label className="block">
      <span
        className={
          compact
            ? "text-[clamp(7px,0.52vw,9px)] font-medium text-black/55"
            : "text-[11px] font-medium text-black/60"
        }
      >
        {label}
      </span>

      <select
        value={value}
        onChange={(event) => onChange(event.target.value)}
        className={
          compact
            ? "mt-0.5 h-[clamp(28px,2vw,34px)] w-full rounded-[clamp(6px,0.5vw,9px)] border border-black/[0.08] px-[clamp(7px,0.55vw,10px)] text-[clamp(7.5px,0.55vw,10px)] outline-none focus:border-red-600"
            : "mt-1.5 h-10 w-full rounded-xl border border-black/[0.08] px-3 text-[11px] outline-none focus:border-red-600 sm:rounded-2xl"
        }
      >
        <option value="efectivo">Efectivo</option>
        <option value="transferencia">Transferencia</option>
        <option value="nequi">Nequi</option>
        <option value="daviplata">Daviplata</option>
        <option value="tarjeta">Tarjeta</option>
        {allowDeferred && <option value="addi">Addi</option>}
        {allowDeferred && (
          <option value="sistecredito">Sistecrédito</option>
        )}
        <option value="otro">Otro</option>
      </select>
    </label>
  );
}