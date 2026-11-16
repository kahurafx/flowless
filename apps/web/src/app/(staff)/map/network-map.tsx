"use client";

import { affectedConnections, dmaMembership, traceDirectional, traceIsolation } from "@flowless/network";
import type { NodeType } from "@flowless/shared-types";
import { CheckIcon, InfoIcon, LayersIcon, MapIcon, RouteIcon, Undo2Icon, XIcon } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import type { NetworkMapData } from "@/data/gis";
import { formatWhen } from "@/lib/dates";
import { useResolvedTheme } from "@/lib/use-resolved-theme";
import { updateDma, updateNode } from "./actions";
import { AssetPanel, type Selection } from "./asset-panel";
import { AssetPopup } from "./asset-popup";
import { BranchPill } from "./branch-pill";
import { DeletedPopup } from "./deleted-popup";
import { NewNodeDialog, NewPipeDialog, type PipeDraft } from "./create-dialogs";
import { DmaPanel, NewDmaDialog, type DrawPurpose } from "./dma-panel";
import { FloatingPanel } from "./floating-panel";
import type { LatLng } from "./geojson";
import { LayersPanel } from "./layers-panel";
import { NODE_TYPES, type ColorMode, type DeletedView, type Tool, type TraceMode } from "./map-config";
import { assignSubnetworks, deletedInDma, dmaOnly, findAssetById, restoreAvailability, showsLive, toDeletedAssets, tracesAvailable, withDmaParam, type DeletedAsset, type LinkedAsset } from "./map-modes";
import { MapToolbar } from "./map-toolbar";
import { assetActions, assetFacts, toolStates } from "./map-view";
import { TracePanel, type TraceResult } from "./trace-panel";
import { useAssetPopup } from "./use-asset-popup";
import { useNetworkMap, type MapClick, type MapState } from "./use-network-map";

type PanelName = "layers" | "trace" | "dmas" | "details";
/** Below `lg` the cards are chips and sheets, and only one is open at a time. */
const compactScreen = () => typeof window !== "undefined" && window.matchMedia("(max-width: 1023px)").matches;
interface TraceStart {
  mode: TraceMode;
  startNodeId?: string;
  failedPipeId?: string;
  skipValveIds: string[];
}

/** The network map (G-01 to G-03): branch chooser, edit tools that save, traces and DMA membership. */
export function NetworkMap({ data }: { data: NetworkMapData }) {
  const { branch, nodes, pipes, structures, connections, dmas, tiers, can } = data;
  const dark = useResolvedTheme() === "dark";
  const container = useRef<HTMLDivElement>(null);

  // Open cards. Layers is open on a wide screen; everything starts closed on a phone.
  const [open, setOpen] = useState<Record<PanelName, boolean>>(() => ({ layers: !data.initialDmaId && !compactScreen(), trace: false, dmas: data.initialDmaId !== null, details: false }));
  const [popup, setPopup] = useState<{ kind: Selection["kind"]; id: string; lat: number; lng: number; key: string } | null>(null);
  const detailsRef = useRef<HTMLElement>(null);
  const [tool, setTool] = useState<Tool>("select");
  const [selection, setSelection] = useState<Selection | null>(null);
  const [visibleTypes, setVisibleTypes] = useState<ReadonlySet<NodeType>>(new Set(NODE_TYPES));
  const [showStructures, setShowStructures] = useState(true);
  const [showConnections, setShowConnections] = useState(false);
  const [selectedDmaId, setSelectedDmaId] = useState<string | null>(data.initialDmaId);
  const [isolatedDmaId, setIsolatedDmaId] = useState<string | null>(data.initialDmaId);
  const [traceMode, setTraceMode] = useState<TraceMode | null>(null);
  const [trace, setTrace] = useState<TraceStart | null>(null);
  const [colorMode, setColorMode] = useState<ColorMode>("condition");
  const [deletedView, setDeletedView] = useState<DeletedView>("hide");
  const [deletedPopup, setDeletedPopup] = useState<{ asset: DeletedAsset; key: string } | null>(null);

  // Drawing and placing.
  const [newNodeAt, setNewNodeAt] = useState<LatLng | null>(null);
  const [pipeFrom, setPipeFrom] = useState<string | null>(null);
  const [pipeVertices, setPipeVertices] = useState<LatLng[]>([]);
  const [pipeDraft, setPipeDraft] = useState<PipeDraft | null>(null);
  const [moveId, setMoveId] = useState<string | null>(null);
  const [dmaDraw, setDmaDraw] = useState<{ purpose: DrawPurpose; points: LatLng[] } | null>(null);
  const [dmaRing, setDmaRing] = useState<LatLng[] | null>(null);

  const writable = branch === "main" ? can.post : can.edit;
  const why = !can.edit && !can.post ? "You can view the network but not change it." : branch === "main" && !can.post ? "The live network is changed by posting a branch. Switch to your field branch or a job's branch to propose edits." : null;
  const jobId = data.job && data.job.branch === branch ? data.job.id : undefined;

  const nodeById = useMemo(() => new Map(nodes.map((n) => [n.id, n])), [nodes]);

  // Traces run on the branch as loaded: the same @flowless/network functions the server runs.
  const traceResult = useMemo<TraceResult | null>(() => {
    if (!trace) return null;
    if (trace.mode === "isolation" && trace.failedPipeId) {
      const r = traceIsolation(trace.failedPipeId, nodes, pipes, trace.skipValveIds);
      return {
        mode: "isolation",
        affected: r.affectedNodes,
        valvesToClose: r.valvesToClose,
        alreadyClosed: r.alreadyClosed,
        unisolatedSources: r.unisolatedSources.length,
        customers: affectedConnections(trace.failedPipeId, nodes, pipes, connections, trace.skipValveIds),
      };
    }
    if ((trace.mode === "upstream" || trace.mode === "downstream") && trace.startNodeId) {
      return { mode: trace.mode, affected: traceDirectional(trace.startNodeId, trace.mode, nodes, pipes), valvesToClose: [], alreadyClosed: [], unisolatedSources: 0, customers: null };
    }
    return null;
  }, [trace, nodes, pipes, connections]);

  const selectedDma = dmas.find((d) => d.id === selectedDmaId) ?? null;
  const membership = useMemo(
    () => (selectedDma?.inletMeterId ? dmaMembership({ inletMeterId: selectedDma.inletMeterId, ring: selectedDma.ring, boundaryValveIds: selectedDma.boundaryValveIds }, nodes, pipes) : null),
    [selectedDma, nodes, pipes],
  );
  // "Showing only a DMA": the server's own dmaMembership, through dmaOnly (nodes, pipes, structures, connections).
  const isolated = useMemo(
    () => (selectedDma && isolatedDmaId && isolatedDmaId === selectedDmaId ? dmaOnly(selectedDma, nodes, pipes, connections) : null),
    [selectedDma, isolatedDmaId, selectedDmaId, nodes, pipes, connections],
  );
  // Keep the address in step with the pill: `?dma=` while one DMA is on its own, gone when everything shows
  // (also drops a `?dma=` that names no DMA here).
  useEffect(() => {
    const next = withDmaParam(window.location.search, isolatedDmaId);
    if (next !== window.location.search) window.history.replaceState(window.history.state, "", `${window.location.pathname}${next}${window.location.hash}`);
  }, [isolatedDmaId]);

  const deletedAll = useMemo(() => toDeletedAssets(data.deleted), [data.deleted]);
  const deletedShown = useMemo(() => (isolated && selectedDma ? deletedInDma(deletedAll, selectedDma.ring) : deletedAll), [deletedAll, isolated, selectedDma]);
  const subnetworkView = useMemo(() => {
    const a = assignSubnetworks(data.subnetworks, nodes, pipes);
    return { entries: a.entries, tags: { nodes: a.nodes, pipes: a.pipes, dashed: new Set(a.entries.filter((e) => e.dashed).map((e) => e.id)) } };
  }, [data.subnetworks, nodes, pipes]);
  const restore = restoreAvailability({ branch, canDelete: can.remove, canPost: can.post });

  const drawing: MapState["drawing"] = dmaDraw
    ? { kind: "dma", points: dmaDraw.points }
    : tool === "draw-pipe" && pipeFrom
      ? { kind: "pipe", points: [nodeById.get(pipeFrom)!.location, ...pipeVertices] }
      : null;

  const fit = useMemo<MapState["fit"]>(() => {
    if (traceResult && trace) {
      return { key: `trace:${trace.startNodeId ?? trace.failedPipeId}:${trace.skipValveIds.length}`, points: traceResult.affected.map((n) => n.location), maxZoom: 17 };
    }
    if (selectedDma && membership) {
      return { key: `dma:${selectedDma.id}`, points: [...selectedDma.ring, ...membership.memberIds.flatMap((id) => nodeById.get(id)?.location ?? [])] };
    }
    return { key: `all:${branch}`, points: [...nodes.map((n) => n.location), ...structures.map((s) => s.location), ...pipes.flatMap((p) => p.path)], maxZoom: 16 };
  }, [traceResult, trace, selectedDma, membership, nodeById, nodes, structures, pipes, branch]);

  const state: MapState = {
    dark,
    nodes,
    pipes,
    structures,
    connections,
    dmas,
    visibleTypes,
    showStructures,
    showConnections: showConnections || traceMode === "isolation",
    isolated,
    colorMode,
    subnetworks: subnetworkView,
    deletedView,
    deleted: deletedShown,
    selectedDmaId,
    trace: traceResult ? { mode: traceResult.mode, nodes: traceResult.affected, startNodeId: trace?.startNodeId, failedPipeId: trace?.failedPipeId } : null,
    emphasis: traceResult
      ? { ids: traceResult.affected.map((n) => n.id), warningIds: traceResult.valvesToClose.map((n) => n.id) }
      : membership
        ? { ids: membership.memberIds, warningIds: [...membership.openBoundaryValveIds, ...membership.outsideBoundary] }
        : null,
    affectedConnectionIds: traceResult?.customers ? [...traceResult.customers.onSection, ...traceResult.customers.alsoLosingSupply].map((c) => c.id) : [],
    selected: selection,
    drawing,
    crosshair: tool !== "select" || dmaDraw !== null || traceMode !== null,
    fit,
  };

  const setPanel = (name: PanelName, value: boolean) =>
    setOpen((prev) => {
      const next = value && compactScreen() ? { layers: false, trace: false, dmas: false, details: false } : { ...prev };
      next[name] = value;
      return next;
    });

  const chooseTool = (next: Tool) => {
    setPopup(null);
    setTool(next);
    setPipeFrom(null);
    setPipeVertices([]);
    setMoveId(null);
    setDmaDraw(null);
    if (next !== "select") {
      setTraceMode(null);
      setTrace(null);
    }
  };

  /** From a list in a card: select and show the details card (no popup, there is no spot on the map to anchor to). */
  const select = (kind: Selection["kind"], id: string) => {
    setSelection({ kind, id });
    setPopup(null);
    setPanel("details", true);
  };

  const formatDate = (d: Date | null) => (d ? formatWhen(d, data.locale, data.timeZone, "date") : "Never");
  const assets = { nodes, pipes, structures, connections };

  // Set once the map exists (below): the click handler is created before the map is.
  const flyRef = useRef<(at: LatLng) => void>(() => {});
  const flyTo = (at: LatLng) => flyRef.current(at);

  /** A deleted asset's popup (from the map or the list in Layers): what it was, when, and Restore where allowed. */
  const openDeleted = (asset: DeletedAsset) => {
    setSelection(null);
    setPopup(null);
    setPanel("details", false);
    setDeletedPopup({ asset, key: `deleted:${asset.kind}:${asset.id}:${Date.now()}` });
    flyTo(asset.at);
  };

  const onClick = (click: MapClick) => {
    if (click.feature?.kind === "deleted") {
      const asset = deletedAll.find((d) => d.id === click.feature!.id);
      // Only while just looking: a tool or a trace in progress treats it as empty ground.
      if (asset && tool === "select" && !dmaDraw && !traceMode) openDeleted(asset);
      return;
    }
    setDeletedPopup(null);
    // A DMA's shaded area is only something to click while selecting; when placing or drawing it is empty ground.
    const f = click.feature?.kind === "dma" && tool !== "select" ? null : click.feature;
    if (f?.kind === "deleted") return;
    if (dmaDraw) {
      setDmaDraw({ ...dmaDraw, points: [...dmaDraw.points, click.point] });
      return;
    }
    if (tool === "add-node") {
      if (!f) setNewNodeAt(click.point);
      return;
    }
    if (tool === "move-node" && moveId) {
      const node = nodeById.get(moveId);
      setMoveId(null);
      setTool("select");
      if (!node) return;
      void updateNode({ branch, id: node.id, baseVersionId: node.versionId, patch: { location: click.point } }).then((r) =>
        r.error === null ? toast.success(`${node.name} moved`) : toast.error(r.error),
      );
      return;
    }
    if (tool === "draw-pipe") {
      if (f?.kind === "node") {
        if (!pipeFrom) {
          setPipeFrom(f.id);
          return;
        }
        if (f.id === pipeFrom) return;
        const from = nodeById.get(pipeFrom)!;
        const to = nodeById.get(f.id)!;
        setPipeDraft({ fromNodeId: from.id, toNodeId: to.id, fromName: from.name, toName: to.name, path: [from.location, ...pipeVertices, to.location] });
      } else if (pipeFrom && !f) {
        setPipeVertices((v) => [...v, click.point]);
      }
      return;
    }
    // Select tool.
    if (traceMode === "upstream" || traceMode === "downstream") {
      if (f?.kind === "node") setTrace({ mode: traceMode, startNodeId: f.id, skipValveIds: [] });
      return;
    }
    if (traceMode === "isolation") {
      if (f?.kind === "pipe") setTrace({ mode: "isolation", failedPipeId: f.id, skipValveIds: [] });
      return;
    }
    if (f?.kind === "dma") {
      setSelectedDmaId(f.id === selectedDmaId ? null : f.id);
      setPanel("dmas", true);
    } else if (f) {
      // An asset opens its popup where it sits (a pipe, where it was clicked); Details is one click further.
      const at = assetFacts({ kind: f.kind, id: f.id }, assets, formatDate)?.at ?? click.point;
      setSelection({ kind: f.kind, id: f.id });
      setPopup({ kind: f.kind, id: f.id, lat: at.lat, lng: at.lng, key: `${f.kind}:${f.id}:${click.point.lat},${click.point.lng}` });
    } else {
      setSelection(null);
      setPopup(null);
      setPanel("details", false);
    }
  };

  const { mapRef, ready } = useNetworkMap(container, state, onClick, data.center);
  useEffect(() => {
    flyRef.current = (at) => {
      const map = mapRef.current;
      if (!map) return;
      const still = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      map.flyTo({ center: [at.lng, at.lat], zoom: Math.max(map.getZoom(), 17), duration: still ? 0 : 700 });
    };
  }, [mapRef]);

  // The popup shows only for something on this branch; if an edit removed it, it goes away.
  const popupFacts = popup ? assetFacts(popup, assets, formatDate) : null;
  const popupElement = useAssetPopup(mapRef, ready, popup && popupFacts ? popup : null, () => {
    setPopup(null);
    if (!open.details) setSelection(null);
  });
  // A deleted asset that has just been restored is no longer in the list: its popup goes with it.
  const deletedNow = deletedPopup ? (deletedAll.find((d) => d.kind === deletedPopup.asset.kind && d.id === deletedPopup.asset.id) ?? null) : null;
  const deletedElement = useAssetPopup(mapRef, ready, deletedPopup && deletedNow ? { ...deletedPopup.asset.at, key: deletedPopup.key } : null, () => setDeletedPopup(null));

  const changeDeletedView = (view: DeletedView) => {
    setDeletedView(view);
    setDeletedPopup(null);
    if (view === "only") {
      // Deleted assets are no part of traces or editing: leave both.
      chooseTool("select");
      clearTrace();
      setSelection(null);
      setPopup(null);
      setPanel("details", false);
    }
  };

  /** "Find asset": fly to it and open its popup, the keyboard route to what a click would open. */
  const findAsset = (a: LinkedAsset) => {
    if (deletedView === "only") setDeletedView("show");
    setDeletedPopup(null);
    // An asset outside the one DMA on its own would stay hidden: show everything.
    const member =
      isolated &&
      (a.kind === "node" ? isolated.nodeIds.includes(a.id) : a.kind === "structure" ? isolated.structureIds.includes(a.id) : a.kind === "pipe" ? isolated.pipeIds.includes(a.id) : isolated.connectionIds.includes(a.id));
    if (isolated && !member) setIsolatedDmaId(null);
    if (a.kind === "connection") setShowConnections(true);
    chooseTool("select");
    setSelection({ kind: a.kind, id: a.id });
    setPopup({ kind: a.kind, id: a.id, lat: a.at.lat, lng: a.at.lng, key: `find:${a.kind}:${a.id}:${Date.now()}` });
    flyTo(a.at);
    if (compactScreen()) setPanel("layers", false);
  };

  // `?asset=<id>`: once the map exists, fly to the asset and open its popup, once. An unknown id leaves the whole map.
  const deepLinked = useRef(false);
  useEffect(() => {
    if (!ready || deepLinked.current) return;
    deepLinked.current = true;
    const a = findAssetById(data.initialAssetId, { nodes, pipes, structures, connections });
    // eslint-disable-next-line react-hooks/set-state-in-effect -- the link is applied once, when the external map first becomes ready
    if (a) findAsset(a);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- runs once, when the map first becomes ready
  }, [ready]);

  const popupNode = popup?.kind === "node" ? (nodeById.get(popup.id) ?? null) : null;
  const closeDetails = () => {
    setPanel("details", false);
    setSelection(null);
  };
  const detailsShown = open.details && selection !== null;
  useEffect(() => {
    if (detailsShown) detailsRef.current?.focus();
  }, [detailsShown]);

  const startDma = (purpose: DrawPurpose) => {
    chooseTool("draw-dma");
    setDmaDraw({ purpose, points: [] });
    toast.message(`Click the map to outline ${purpose.name}, then choose Finish.`);
  };

  const finishDma = async () => {
    if (!dmaDraw || dmaDraw.points.length < 3) return;
    const { purpose, points } = dmaDraw;
    if (purpose.type === "create") {
      setDmaRing(points);
      return;
    }
    const dma = dmas.find((d) => d.id === purpose.dmaId);
    if (!dma) return;
    const result = await updateDma({ branch, id: dma.id, baseVersionId: dma.versionId, patch: { ring: points } });
    if (result.error !== null) toast.error(result.error);
    else {
      toast.success(`${purpose.name} boundary saved`);
      chooseTool("select");
    }
  };

  const clearTrace = () => {
    setTraceMode(null);
    setTrace(null);
  };
  const selectTraceMode = (mode: TraceMode) => {
    if (!tracesAvailable(deletedView)) return;
    setPopup(null);
    setTraceMode(traceMode === mode ? null : mode);
    setTrace(null);
    if (tool !== "select") chooseTool("select");
    setSelectedDmaId(null);
    setIsolatedDmaId(null);
  };

  const toolHint = dmaDraw
    ? `Outlining ${dmaDraw.purpose.name}: ${dmaDraw.points.length} ${dmaDraw.points.length === 1 ? "corner" : "corners"}. At least three, then Finish.`
    : tool === "add-node"
      ? "Click an empty spot on the map to place a node."
      : tool === "move-node"
        ? `Click where ${moveId ? (nodeById.get(moveId)?.name ?? "the node") : "the node"} should go.`
        : tool === "draw-pipe"
          ? pipeFrom
            ? `From ${nodeById.get(pipeFrom)?.name ?? "a node"}: click the map to bend the pipe, or click the end node.`
            : "Click the node the pipe starts at."
          : null;

  const selectedNodeId = selection?.kind === "node" ? selection.id : null;
  const states = toolStates({ writable: writable && showsLive(deletedView), why: showsLive(deletedView) ? why : "Editing is off while only deleted assets are shown.", selectedNodeId });
  const onChooseTool = (next: Tool) => {
    if (next === "move-node") {
      if (!selectedNodeId) return;
      chooseTool("move-node");
      setMoveId(selectedNodeId);
      return;
    }
    // Outlining a DMA starts from the DMA card, where the DMA is chosen.
    if (next === "draw-dma") {
      setPanel("dmas", true);
      return;
    }
    chooseTool(next);
  };

  return (
    <div className="relative size-full overflow-hidden bg-muted">
      <h1 className="sr-only">Network map</h1>
      <p id="network-map-help" className="sr-only">
        Interactive map of the network. With the map focused, use the arrow keys to pan and plus and minus to zoom. Trace results and DMAs are also listed in their cards, and the tools are in the bar at the bottom.
      </p>
      <div ref={container} className="size-full" aria-label="Network map" aria-describedby="network-map-help" role="application" />

      {/* Floating chrome: the overlay lets clicks through to the map; only the cards take them. */}
      <div className="pointer-events-none absolute inset-0 z-10 p-4">
        <div className="flex h-full items-start justify-between gap-2">
          <div className="flex max-h-[calc(100%-6.5rem)] min-h-0 min-w-0 flex-col items-start gap-2">
            <FloatingPanel title="Layers" icon={<LayersIcon />} open={open.layers} onOpenChange={(v) => setPanel("layers", v)}>
              <LayersPanel
                visibleTypes={visibleTypes}
                onToggleType={(type) => setVisibleTypes((prev) => new Set(prev.has(type) ? [...prev].filter((t) => t !== type) : [...prev, type]))}
                showStructures={showStructures}
                onShowStructures={setShowStructures}
                showConnections={showConnections}
                onShowConnections={setShowConnections}
                forceConnections={traceMode === "isolation"}
                colorMode={colorMode}
                onColorMode={setColorMode}
                subnetworkEntries={subnetworkView.entries}
                deletedView={deletedView}
                onDeletedView={changeDeletedView}
                deleted={deletedShown}
                onOpenDeleted={openDeleted}
                findData={{ nodes, structures, connections }}
                onFind={findAsset}
                formatDate={(d) => formatWhen(d, data.locale, data.timeZone, "date")}
              />
            </FloatingPanel>
            <FloatingPanel title="DMAs" icon={<MapIcon />} open={open.dmas} onOpenChange={(v) => setPanel("dmas", v)}>
              <DmaPanel
                dmas={dmas}
                undrawn={data.undrawnDmas}
                nodes={nodes}
                branch={branch}
                writable={writable}
                selectedId={selectedDmaId}
                membership={membership}
                isolatedId={isolatedDmaId}
                drawing={dmaDraw?.purpose ?? null}
                onSelect={(id) => {
                  setSelectedDmaId(id);
                  setIsolatedDmaId(null);
                  if (id) clearTrace();
                }}
                onIsolate={setIsolatedDmaId}
                onDraw={(purpose) => {
                  startDma(purpose);
                  // On a phone the card would hide the map being drawn on.
                  if (compactScreen()) setPanel("dmas", false);
                }}
              />
            </FloatingPanel>
          </div>

          <div className="flex min-w-0 flex-1 flex-col items-center gap-2 max-lg:px-0">
            <BranchPill branch={branch} choices={data.branches} job={data.job} canPost={can.post} writable={writable} why={why} />
            {isolated && selectedDma && (
              <div className="floating-card pointer-events-auto flex max-w-full items-center gap-1 rounded-full py-1 pr-1 pl-3 text-sm">
                <span className="size-2.5 shrink-0 rounded-sm" style={{ background: selectedDma.color }} aria-hidden />
                <span className="min-w-0 truncate" role="status">
                  Showing only {selectedDma.name}
                </span>
                <Button variant="ghost" size="sm" className="rounded-full" onClick={() => setIsolatedDmaId(null)}>
                  Show all
                </Button>
              </div>
            )}
            {(toolHint || tool !== "select") && (
              <div className="floating-card pointer-events-auto flex max-w-full flex-wrap items-center justify-center gap-1.5 rounded-xl p-2 text-sm">
                {toolHint && (
                  <p className="px-1 text-center" role="status">
                    {toolHint}
                  </p>
                )}
                {dmaDraw && (
                  <>
                    <Button size="sm" disabled={dmaDraw.points.length < 3} onClick={finishDma}>
                      <CheckIcon />
                      Finish
                    </Button>
                    <Button size="sm" variant="outline" disabled={dmaDraw.points.length === 0} onClick={() => setDmaDraw({ ...dmaDraw, points: dmaDraw.points.slice(0, -1) })}>
                      <Undo2Icon />
                      Undo corner
                    </Button>
                  </>
                )}
                {tool === "draw-pipe" && pipeVertices.length > 0 && (
                  <Button size="sm" variant="outline" onClick={() => setPipeVertices((v) => v.slice(0, -1))}>
                    <Undo2Icon />
                    Undo bend
                  </Button>
                )}
                {tool !== "select" && (
                  <Button size="sm" variant="ghost" onClick={() => chooseTool("select")}>
                    <XIcon />
                    Cancel
                  </Button>
                )}
              </div>
            )}
          </div>

          <div className="flex max-h-[calc(100%-6.5rem)] min-h-0 min-w-0 flex-col items-end gap-2">
            <FloatingPanel title="Trace" icon={<RouteIcon />} open={open.trace} onOpenChange={(v) => setPanel("trace", v)}>
              {!tracesAvailable(deletedView) && (
                <p className="mb-3 text-sm text-muted-foreground" role="status">
                  Traces are off while only deleted assets are shown. Choose Hide or Show under Deleted assets in Layers.
                </p>
              )}
              <TracePanel
                mode={traceMode}
                result={traceResult}
                onMode={selectTraceMode}
                onSkip={(valveId) => trace && setTrace({ ...trace, skipValveIds: [...trace.skipValveIds, valveId] })}
                onClear={clearTrace}
                onSelectNode={(id) => select("node", id)}
              />
            </FloatingPanel>
            {detailsShown && (
              <FloatingPanel
                title="Asset details"
                icon={<InfoIcon />}
                open
                onOpenChange={closeDetails}
                onClose={closeDetails}
                panelRef={detailsRef}
                onKeyDown={(e) => {
                  // Only this card's own keys: Escape inside a dialog (a portal child) closes the dialog, not the card.
                  if (e.key === "Escape" && e.currentTarget.contains(e.target as Node)) closeDetails();
                }}
              >
                <AssetPanel
                  selection={selection}
                  nodes={nodes}
                  pipes={pipes}
                  structures={structures}
                  connections={connections}
                  branch={branch}
                  writable={writable}
                  canLog={can.edit}
                  canDelete={can.remove}
                  jobId={jobId}
                  locale={data.locale}
                  timeZone={data.timeZone}
                  onMove={(id) => {
                    chooseTool("move-node");
                    setMoveId(id);
                    if (compactScreen()) setPanel("details", false);
                  }}
                  onClear={closeDetails}
                />
              </FloatingPanel>
            )}
          </div>
        </div>

        <div className="absolute inset-x-4 bottom-7 flex justify-center">
          <MapToolbar active={tool} states={states} onChoose={onChooseTool} />
        </div>
      </div>

      {popupElement &&
        popup &&
        popupFacts &&
        createPortal(
          <AssetPopup
            facts={popupFacts}
            actions={assetActions({ kind: popup.kind, nodeType: popupFacts.nodeType, writable, canLog: can.edit, canDelete: can.remove })}
            assetId={popup.id}
            node={popupNode}
            branch={branch}
            jobId={jobId}
            onDetails={() => {
              setPopup(null);
              setPanel("details", true);
            }}
            onEscape={() => {
              setPopup(null);
              if (!open.details) setSelection(null);
            }}
          />,
          popupElement,
        )}

      {deletedElement &&
        deletedNow &&
        createPortal(
          <DeletedPopup
            asset={deletedNow}
            when={formatWhen(deletedNow.deletedAt, data.locale, data.timeZone, "short")}
            restore={restore}
            onRestored={() => setDeletedPopup(null)}
            onEscape={() => setDeletedPopup(null)}
          />,
          deletedElement,
        )}

      <NewNodeDialog branch={branch} at={newNodeAt} onClose={() => setNewNodeAt(null)} />
      <NewPipeDialog
        branch={branch}
        draft={pipeDraft}
        onClose={() => {
          setPipeDraft(null);
          setPipeFrom(null);
          setPipeVertices([]);
        }}
      />
      <NewDmaDialog
        branch={branch}
        purpose={dmaDraw?.purpose.type === "create" ? dmaDraw.purpose : null}
        ring={dmaRing}
        nodes={nodes}
        tiers={tiers}
        onClose={() => {
          setDmaRing(null);
          chooseTool("select");
        }}
      />
    </div>
  );
}
