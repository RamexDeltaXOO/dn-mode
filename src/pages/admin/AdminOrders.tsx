import { Fragment, useState } from "react";
import { trpc } from "@/providers/trpc";
import { useBulkSelection } from "@/hooks/useBulkSelection";
import { BulkActionBar, SelectAllCell, SelectCell } from "@/components/admin/BulkSelection";
import { ChevronDown, Package, MapPin, ExternalLink, FileDown, Trash2, MoveHorizontal, CreditCard } from "lucide-react";
import { carrierLabel } from "@contracts/constants";

const statusColors: Record<string, string> = {
  pending: "bg-yellow-100 text-yellow-800",
  processing: "bg-blue-100 text-blue-800",
  shipped: "bg-purple-100 text-purple-800",
  delivered: "bg-green-100 text-green-800",
  cancelled: "bg-red-100 text-red-800",
};

const statusLabels: Record<string, string> = {
  pending: "En attente",
  processing: "En cours",
  shipped: "Expedie",
  delivered: "Livre",
  cancelled: "Annule",
};

type OrderStatus = "pending" | "processing" | "shipped" | "delivered" | "cancelled";

const statusOptions: OrderStatus[] = ["pending", "processing", "shipped", "delivered", "cancelled"];

export default function AdminOrders() {
  const [statusFilter, setStatusFilter] = useState("");
  const [expandedOrder, setExpandedOrder] = useState<number | null>(null);
  const [feedback, setFeedback] = useState("");

  const { data: ordersData, isLoading } = trpc.order.list.useQuery(
    statusFilter ? { status: statusFilter, page: 1, limit: 50 } : { page: 1, limit: 50 }
  );
  const utils = trpc.useUtils();
  const updateStatus = trpc.order.updateStatus.useMutation({
    onSuccess: () => utils.order.list.invalidate(),
  });

  const deleteOrder = trpc.order.delete.useMutation({
    onSuccess: (data) => {
      utils.order.list.invalidate();
      setExpandedOrder(null);
      if (data.success) setFeedback(`Commande ${data.orderNumber} supprimee.`);
      setTimeout(() => setFeedback(""), 4000);
    },
  });

  const createLabel = trpc.sendcloud.createLabel.useMutation({
    onSuccess: (result) => {
      if (!result.ok) return;
      utils.order.list.invalidate();
      utils.order.getById.invalidate();
    },
  });

  // Les liens d'etiquette Sendcloud exigent les cles API : le PDF passe par le serveur.
  const labelPdf = trpc.sendcloud.labelPdf.useMutation({
    onSuccess: (data) => {
      if (!data.ok) return;
      const bytes = Uint8Array.from(atob(data.base64), (c) => c.charCodeAt(0));
      const url = URL.createObjectURL(new Blob([bytes], { type: "application/pdf" }));
      const link = document.createElement("a");
      link.href = url;
      link.download = data.filename;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 10_000);
    },
  });

  const { data: orderDetail } = trpc.order.getById.useQuery(
    { id: expandedOrder! },
    { enabled: !!expandedOrder }
  );

  const orders = ordersData?.orders || [];

  // "Tout selectionner" porte sur les commandes du filtre de statut affiche.
  const selection = useBulkSelection(orders.map((o) => o.id));
  const deleteOrders = trpc.order.deleteMany.useMutation({
    onSuccess: (data, { ids }) => {
      utils.order.list.invalidate();
      selection.clear();
      if (expandedOrder !== null && ids.includes(expandedOrder)) setExpandedOrder(null);
      setFeedback(`${data.deleted} commande(s) supprimee(s).`);
      setTimeout(() => setFeedback(""), 4000);
    },
  });

  return (
    <div>
      <div className="flex flex-wrap items-center justify-between gap-3 mb-6">
        <h1 className="text-2xl font-light text-[#222222]">Commandes</h1>
        {feedback && <span className="text-[0.8125rem] text-green-700">{feedback}</span>}
      </div>

      {/* Filters */}
      <div className="flex gap-3 mb-4">
        <select
          value={statusFilter}
          onChange={(e) => setStatusFilter(e.target.value)}
          className="border border-[#e0e0e0] px-3 py-2 text-[0.8125rem] outline-none focus:border-[#222222] bg-white"
        >
          <option value="">Tous les statuts</option>
          {statusOptions.map((s) => (
            <option key={s} value={s}>{statusLabels[s]}</option>
          ))}
        </select>
      </div>

      {/* Les colonnes restent accessibles par defilement sur telephone. */}
      <p className="mb-2 flex items-center gap-2 text-[0.75rem] text-[#777777] sm:hidden">
        <MoveHorizontal size={16} aria-hidden="true" /> Faites defiler le tableau pour voir les actions
      </p>
      <div className="max-w-full bg-white shadow-sm border border-[#e8e8e8] overflow-x-auto overscroll-x-contain"
        role="region" tabIndex={0} aria-label="Liste des commandes, defilement horizontal">
        <table className="w-full min-w-[850px] text-left">
          <thead>
            <tr className="border-b border-[#f0f0f0]">
              <SelectAllCell selection={selection} />
              <th className="px-4 py-3 text-[0.6875rem] uppercase tracking-[1px] text-[#999999] font-normal">#</th>
              <th className="px-4 py-3 text-[0.6875rem] uppercase tracking-[1px] text-[#999999] font-normal">Client</th>
              <th className="px-4 py-3 text-[0.6875rem] uppercase tracking-[1px] text-[#999999] font-normal">Date</th>
              <th className="px-4 py-3 text-[0.6875rem] uppercase tracking-[1px] text-[#999999] font-normal">Total</th>
              <th className="px-4 py-3 text-[0.6875rem] uppercase tracking-[1px] text-[#999999] font-normal">Statut</th>
              <th className="px-4 py-3 text-[0.6875rem] uppercase tracking-[1px] text-[#999999] font-normal"></th>
              <th className="px-4 py-3 text-[0.6875rem] uppercase tracking-[1px] text-[#999999] font-normal"></th>
            </tr>
          </thead>
          <tbody>
            {isLoading ? (
              <tr>
                <td colSpan={8} className="px-4 py-8 text-center text-[0.8125rem] text-[#999999]">Chargement...</td>
              </tr>
            ) : orders.length === 0 ? (
              <tr>
                <td colSpan={8} className="px-4 py-8 text-center text-[0.8125rem] text-[#999999]">Aucune commande</td>
              </tr>
            ) : (
              orders.map((order) => (
                <Fragment key={order.id}>
                  <tr
                    className={`border-b border-[#f8f8f8] hover:bg-[#fafafa] cursor-pointer ${selection.isSelected(order.id) ? "bg-[#f6f6f6]" : ""}`}
                    onClick={() => setExpandedOrder(expandedOrder === order.id ? null : order.id)}
                  >
                    <SelectCell selection={selection} id={order.id} />
                    <td className="px-4 py-3 text-[0.8125rem] font-medium">{order.orderNumber}</td>
                    <td className="px-4 py-3 text-[0.8125rem] text-[#666666]">
                      {order.firstName} {order.lastName || order.email}
                    </td>
                    <td className="px-4 py-3 text-[0.75rem] text-[#999999]">
                      {new Date(order.createdAt).toLocaleDateString("fr-FR")}
                    </td>
                    <td className="px-4 py-3 text-[0.8125rem] font-medium">
                      €{parseFloat(order.total as string).toFixed(2)}
                    </td>
                    <td className="px-4 py-3">
                      <select
                        value={order.status || ""}
                        onClick={(e) => e.stopPropagation()}
                        onChange={(e) => {
                          e.stopPropagation();
                          updateStatus.mutate({ id: order.id, status: e.target.value as OrderStatus });
                        }}
                        className={`text-[0.625rem] uppercase tracking-[1px] px-2 py-1 border-0 cursor-pointer ${statusColors[order.status || ""]}`}
                      >
                        {statusOptions.map((s) => (
                          <option key={s} value={s}>{statusLabels[s] || s}</option>
                        ))}
                      </select>
                    </td>
                    <td className="px-4 py-3">
                      <ChevronDown
                        size={14}
                        className={`text-[#999999] transition-transform ${expandedOrder === order.id ? "rotate-180" : ""}`}
                      />
                    </td>
                    <td className="px-4 py-3">
                      <button
                        onClick={(e) => {
                          e.stopPropagation();
                          if (
                            confirm(
                              `Supprimer definitivement la commande ${order.orderNumber} ?\n\nLes articles et les paiements associes seront egalement supprimes. Cette action est irreversible.`,
                            )
                          ) {
                            deleteOrder.mutate({ id: order.id });
                          }
                        }}
                        disabled={deleteOrder.isPending}
                        title="Supprimer la commande"
                        className="p-1 hover:bg-red-50 text-red-600 disabled:opacity-40"
                      >
                        <Trash2 size={14} />
                      </button>
                    </td>
                  </tr>
                  {expandedOrder === order.id && orderDetail && (
                    <tr>
                      <td colSpan={8} className="px-4 py-4 bg-[#fafafa]">
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                          <div>
                            <h4 className="text-[0.6875rem] uppercase tracking-[1px] text-[#999999] mb-2">Articles</h4>
                            {orderDetail.items?.map((item) => (
                              <div key={item.id} className="flex justify-between py-1 text-[0.75rem]">
                                <span>{item.productName} x{item.quantity}</span>
                                <span>€{parseFloat(item.totalPrice as string).toFixed(2)}</span>
                              </div>
                            )) || <p className="text-[0.75rem] text-[#999999]">Non disponible</p>}
                            {Number(orderDetail.discount) > 0 && (
                              <div className="flex justify-between py-1 text-[0.75rem]">
                                <span>Remise</span>
                                <span>−€{Number(orderDetail.discount).toFixed(2)}</span>
                              </div>
                            )}
                            <div className="border-t border-[#e0e0e0] mt-2 pt-2 flex justify-between text-[0.75rem] font-medium">
                              <span>Total</span>
                              <span>€{parseFloat(orderDetail.total as string).toFixed(2)}</span>
                            </div>
                          </div>
                          <div>
                            <h4 className="text-[0.6875rem] uppercase tracking-[1px] text-[#999999] mb-2">Livraison</h4>
                            <p className="text-[0.75rem] text-[#666666]">
                              {orderDetail.address}<br />
                              {orderDetail.postalCode} {orderDetail.city}<br />
                              {orderDetail.country}
                            </p>
                            {orderDetail.phone && (
                              <p className="text-[0.75rem] text-[#666666] mt-1">{orderDetail.phone}</p>
                            )}

                            {orderDetail.shippingCarrier && (
                              <p className="text-[0.75rem] text-[#666666] mt-2 flex items-center gap-1">
                                <Package size={12} className="text-[#999999]" />
                                {carrierLabel(orderDetail.shippingCarrier)}
                                {orderDetail.shippingMethodName ? ` · ${orderDetail.shippingMethodName}` : ""}
                              </p>
                            )}

                            {orderDetail.servicePointName && (
                              <p className="text-[0.75rem] text-[#666666] mt-1 flex items-start gap-1">
                                <MapPin size={12} className="text-[#999999] mt-0.5 flex-shrink-0" />
                                <span>
                                  {orderDetail.servicePointName}
                                  <br />
                                  <span className="text-[#999999]">{orderDetail.servicePointAddress}</span>
                                </span>
                              </p>
                            )}

                            {orderDetail.trackingNumber && (
                              <p className="text-[0.75rem] mt-2">
                                <span className="text-[#999999]">Suivi : </span>
                                {orderDetail.trackingUrl ? (
                                  <a
                                    href={orderDetail.trackingUrl}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    className="text-[#222222] underline inline-flex items-center gap-1"
                                  >
                                    {orderDetail.trackingNumber}
                                    <ExternalLink size={11} />
                                  </a>
                                ) : (
                                  <span className="text-[#222222]">{orderDetail.trackingNumber}</span>
                                )}
                              </p>
                            )}

                            <div className="mt-3 flex flex-wrap items-center gap-2">
                              <button
                                onClick={() => createLabel.mutate({ orderId: orderDetail.id })}
                                disabled={createLabel.isPending || !!orderDetail.sendcloudParcelId}
                                className="min-h-9 text-[0.6875rem] uppercase tracking-[1px] bg-[#222222] text-white px-3 py-2 hover:bg-[#333333] disabled:opacity-40"
                              >
                                {orderDetail.sendcloudParcelId
                                  ? "Etiquette deja generee"
                                  : createLabel.isPending
                                    ? "Creation..."
                                    : "Creer l'etiquette Sendcloud"}
                              </button>
                              {orderDetail.labelUrl && (
                                <button
                                  onClick={() => labelPdf.mutate({ orderId: orderDetail.id })}
                                  disabled={labelPdf.isPending}
                                  className="flex items-center gap-1 text-[0.625rem] uppercase tracking-[1px] border border-[#e0e0e0] px-3 py-1.5 hover:border-[#222222] disabled:opacity-40"
                                >
                                  <FileDown size={11} />
                                  {labelPdf.isPending ? "Telechargement..." : "Telecharger l'etiquette"}
                                </button>
                              )}
                            </div>

                            {labelPdf.variables?.orderId === orderDetail.id && labelPdf.data && !labelPdf.data.ok && (
                              <p role="alert" className="text-[0.75rem] mt-2 text-red-600">{labelPdf.data.message}</p>
                            )}
                            {labelPdf.variables?.orderId === orderDetail.id && labelPdf.error && (
                              <p role="alert" className="text-[0.75rem] mt-2 text-red-600">
                                Echec du telechargement : {labelPdf.error.message}
                              </p>
                            )}

                            {createLabel.variables?.orderId === orderDetail.id && createLabel.data && (
                              createLabel.data.billingIssue ? (
                                <div role="alert" className="mt-3 border border-amber-300 bg-amber-50 p-4 text-[0.8125rem] leading-relaxed text-amber-950">
                                  <p className="flex items-center gap-2 font-medium">
                                    <CreditCard size={17} aria-hidden="true" /> Facturation Sendcloud a completer
                                  </p>
                                  <p className="mt-2">{createLabel.data.message}</p>
                                  <a href="https://panel.sendcloud.sc/" target="_blank" rel="noopener noreferrer"
                                    className="mt-3 inline-flex min-h-9 items-center gap-2 border border-amber-800 px-3 py-2 font-medium hover:bg-amber-100">
                                    Ouvrir Sendcloud <ExternalLink size={14} aria-hidden="true" />
                                  </a>
                                  <p className="mt-2 text-[0.75rem]">
                                    Aucune etiquette n'a ete creee. Reglez la facturation dans Sendcloud, puis relancez la creation ici.
                                  </p>
                                </div>
                              ) : (
                                <p role={createLabel.data.ok ? "status" : "alert"}
                                  className={`text-[0.75rem] mt-2 ${createLabel.data.ok ? "text-green-700" : "text-red-600"}`}>
                                  {createLabel.data.message}
                                </p>
                              )
                            )}
                            {createLabel.variables?.orderId === orderDetail.id && createLabel.error && (
                              <p role="alert" className="mt-2 text-[0.75rem] text-red-600">
                                La creation de l'etiquette a echoue : {createLabel.error.message}
                              </p>
                            )}
                          </div>
                        </div>
                      </td>
                    </tr>
                  )}
                </Fragment>
              ))
            )}
          </tbody>
        </table>
      </div>
      <BulkActionBar
        selection={selection}
        noun="commande(s)"
        onDelete={(ids) => deleteOrders.mutate({ ids })}
        pending={deleteOrders.isPending}
        confirmMessage={`Supprimer definitivement ${selection.selectedIds.length} commande(s) ?\n\nLes articles et les paiements associes seront egalement supprimes. Cette action est irreversible.`}
      />
    </div>
  );
}
