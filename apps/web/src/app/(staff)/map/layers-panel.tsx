"use client";

import { useState } from "react";
import type { NodeType } from "@flowless/shared-types";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { CONDITION_HEX, conditionLabel, CONNECTION_HEX, DELETED_HEX, NODE_TYPE_LABEL, NODE_TYPES, STRUCTURE_HEX, SUBNETWORK_NONE_HEX, type ColorMode, type DeletedView } from "./map-config";
import { findAssets, type DeletedAsset, type FoundAsset, type SubnetworkEntry } from "./map-modes";
import type { ConnectionDto, NodeDto, StructureDto } from "@/data/gis";

function Toggle({ checked, onChange, children, swatch }: { checked: boolean; onChange: (checked: boolean) => void; children: React.ReactNode; swatch?: React.ReactNode }) {
  return (
    <label className="flex min-h-9 cursor-pointer items-center gap-2.5 rounded-md px-1 text-sm">
      <Checkbox checked={checked} onCheckedChange={(v) => onChange(v === true)} />
      {swatch}
      {children}
    </label>
  );
}

/** A small set of exclusive choices as pressed buttons (keyboard: Tab between, Space or Enter to choose). */
function Choice<T extends string>({ label, value, options, onChange }: { label: string; value: T; options: { value: T; label: string }[]; onChange: (v: T) => void }) {
  return (
    <div role="group" aria-label={label}>
      <p className="mb-1.5 text-xs font-medium text-muted-foreground" aria-hidden>
        {label}
      </p>
      <div className="flex gap-1">
        {options.map((o) => (
          <Button key={o.value} size="sm" variant={value === o.value ? "default" : "outline"} aria-pressed={value === o.value} className="flex-1" onClick={() => onChange(o.value)}>
            {o.label}
          </Button>
        ))}
      </div>
    </div>
  );
}

/** Type a name, pick a result (arrow keys, Enter): the keyboard way to an asset on the map (NF-42). */
function FindAsset({ data, onFind }: { data: { nodes: readonly NodeDto[]; structures: readonly StructureDto[]; connections: readonly ConnectionDto[] }; onFind: (asset: FoundAsset) => void }) {
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const results = findAssets(query, data);
  const choose = (a: FoundAsset | undefined) => {
    if (!a) return;
    onFind(a);
    setQuery("");
  };
  return (
    <div>
      <label htmlFor="find-asset" className="mb-1.5 block text-xs font-medium text-muted-foreground">
        Find asset
      </label>
      <Input
        id="find-asset"
        role="combobox"
        aria-expanded={results.length > 0}
        aria-controls="find-asset-results"
        aria-activedescendant={results[active] ? `find-asset-${results[active].id}` : undefined}
        autoComplete="off"
        placeholder="Name or connection number"
        value={query}
        onChange={(e) => {
          setQuery(e.target.value);
          setActive(0);
        }}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown" && results.length) {
            e.preventDefault();
            setActive((i) => Math.min(i + 1, results.length - 1));
          } else if (e.key === "ArrowUp") {
            e.preventDefault();
            setActive((i) => Math.max(i - 1, 0));
          } else if (e.key === "Enter") {
            e.preventDefault();
            choose(results[active]);
          } else if (e.key === "Escape" && query) {
            // Clears the text; the card and popup keep their own Escape.
            e.stopPropagation();
            setQuery("");
          }
        }}
      />
      <ul id="find-asset-results" role="listbox" aria-label="Matching assets" className="mt-1 grid gap-0.5 empty:hidden">
        {results.map((a, i) => (
          <li key={`${a.kind}:${a.id}`} id={`find-asset-${a.id}`} role="option" aria-selected={i === active}>
            <button type="button" tabIndex={-1} className={`flex w-full items-baseline justify-between gap-2 rounded-md px-2 py-1.5 text-left text-sm hover:bg-muted ${i === active ? "bg-muted" : ""}`} onClick={() => choose(a)}>
              <span className="min-w-0 truncate">{a.title}</span>
              <span className="shrink-0 text-xs text-muted-foreground">{a.subtitle}</span>
            </button>
          </li>
        ))}
      </ul>
      {query.trim() && results.length === 0 && (
        <p className="mt-1 text-xs text-muted-foreground" role="status">
          Nothing found.
        </p>
      )}
    </div>
  );
}

export function LayersPanel({
  visibleTypes,
  onToggleType,
  showStructures,
  onShowStructures,
  showConnections,
  onShowConnections,
  forceConnections,
  colorMode,
  onColorMode,
  subnetworkEntries,
  deletedView,
  onDeletedView,
  deleted,
  onOpenDeleted,
  findData,
  onFind,
  formatDate,
}: {
  visibleTypes: ReadonlySet<NodeType>;
  onToggleType: (type: NodeType) => void;
  showStructures: boolean;
  onShowStructures: (show: boolean) => void;
  showConnections: boolean;
  onShowConnections: (show: boolean) => void;
  /** A simulated break always shows who it reaches. */
  forceConnections: boolean;
  colorMode: ColorMode;
  onColorMode: (mode: ColorMode) => void;
  subnetworkEntries: readonly SubnetworkEntry[];
  deletedView: DeletedView;
  onDeletedView: (view: DeletedView) => void;
  /** Deleted assets that are drawn (the list below is the text alternative to them). */
  deleted: readonly DeletedAsset[];
  onOpenDeleted: (asset: DeletedAsset) => void;
  findData: { nodes: readonly NodeDto[]; structures: readonly StructureDto[]; connections: readonly ConnectionDto[] };
  onFind: (asset: FoundAsset) => void;
  formatDate: (d: Date) => string;
}) {
  const only = deletedView === "only";
  return (
    <div className="grid gap-4">
      <FindAsset data={findData} onFind={onFind} />
      <Choice
        label="Colour by"
        value={colorMode}
        onChange={onColorMode}
        options={[
          { value: "condition", label: "Condition" },
          { value: "subnetwork", label: "Subnetwork" },
        ]}
      />
      <Choice
        label="Deleted assets"
        value={deletedView}
        onChange={onDeletedView}
        options={[
          { value: "hide", label: "Hide" },
          { value: "show", label: "Show" },
          { value: "only", label: "Only deleted" },
        ]}
      />
      {only && <p className="-mt-2 text-xs text-muted-foreground">Showing only deleted assets. Traces and editing are off.</p>}
      <fieldset className="grid gap-0.5" disabled={only}>
        <legend className="mb-1 text-xs font-medium text-muted-foreground">Show</legend>
        {NODE_TYPES.map((type) => (
          <Toggle key={type} checked={visibleTypes.has(type)} onChange={() => onToggleType(type)}>
            {NODE_TYPE_LABEL[type]}
          </Toggle>
        ))}
        <Toggle checked={showStructures} onChange={onShowStructures} swatch={<span className="size-3 rounded-full border-2 bg-white" style={{ borderColor: STRUCTURE_HEX }} aria-hidden />}>
          Structures
        </Toggle>
        <Toggle
          checked={showConnections || forceConnections}
          onChange={onShowConnections}
          swatch={<span className="size-3 rounded-full" style={{ background: CONNECTION_HEX.normal }} aria-hidden />}
        >
          Service connections
        </Toggle>
      </fieldset>
      <div>
        {colorMode === "condition" ? (
          <>
            <p className="mb-1.5 text-xs font-medium text-muted-foreground">Condition</p>
            <ul className="flex flex-wrap gap-x-4 gap-y-1 text-sm">
              {(Object.keys(CONDITION_HEX) as (keyof typeof CONDITION_HEX)[]).map((c) => (
                <li key={c} className="inline-flex items-center gap-1.5">
                  <span className="size-2.5 rounded-full" style={{ background: CONDITION_HEX[c] }} aria-hidden />
                  {conditionLabel[c]}
                </li>
              ))}
            </ul>
          </>
        ) : (
          <>
            <p className="mb-1.5 text-xs font-medium text-muted-foreground">Subnetworks</p>
            <ul className="grid gap-1 text-sm">
              {subnetworkEntries.map((s) => (
                <li key={s.id} className="flex items-center gap-2">
                  <span className="relative inline-block h-1.5 w-6 shrink-0 rounded-full" style={{ background: s.color }} aria-hidden>
                    {s.dashed && <span className="absolute inset-x-0 top-1/2 h-px -translate-y-1/2 border-t border-dashed border-white" />}
                  </span>
                  <span className="min-w-0 truncate">{s.name}</span>
                  <span className="ml-auto shrink-0 text-xs text-muted-foreground">
                    {s.nodeCount} {s.nodeCount === 1 ? "node" : "nodes"}
                    {s.dashed ? ", dashed" : ""}
                  </span>
                </li>
              ))}
              <li className="flex items-center gap-2 text-muted-foreground">
                <span className="inline-block h-1.5 w-6 shrink-0 rounded-full" style={{ background: SUBNETWORK_NONE_HEX }} aria-hidden />
                Not in a subnetwork
              </li>
            </ul>
            {subnetworkEntries.length === 0 && <p className="mt-1 text-xs text-muted-foreground">No subnetworks are set up yet, so everything shows as not in one.</p>}
          </>
        )}
        <p className="mt-2 text-xs text-muted-foreground">Thicker lines are larger pipes. Valves, meters and hydrants are drawn larger than junctions.</p>
      </div>
      {deletedView !== "hide" && (
        <div>
          <p className="mb-1.5 flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
            <span className="size-2.5 rounded-full border-2 bg-white" style={{ borderColor: DELETED_HEX }} aria-hidden />
            Deleted assets ({deleted.length})
          </p>
          {deleted.length === 0 ? (
            <p className="text-xs text-muted-foreground">Nothing has been deleted{only ? "" : " here"}.</p>
          ) : (
            <ul className="grid max-h-48 gap-0.5 overflow-y-auto" aria-label="Deleted assets">
              {deleted.map((d) => (
                <li key={`${d.kind}:${d.id}`}>
                  <button type="button" className="flex w-full items-baseline justify-between gap-2 rounded-md px-2 py-1.5 text-left text-sm hover:bg-muted" onClick={() => onOpenDeleted(d)}>
                    <span className="min-w-0 truncate">{d.title}</span>
                    <span className="shrink-0 text-xs text-muted-foreground">
                      {d.subtitle}, {formatDate(d.deletedAt)}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}
