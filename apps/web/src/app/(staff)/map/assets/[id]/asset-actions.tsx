"use client";

import { useRouter } from "next/navigation";
import type { NodeDto, PipeDto, StructureDto } from "@/data/gis";
import { assetPageActions } from "@/lib/gis-view";
import { EditNode, EditPipe, Inspect, Operate, Remove } from "../../asset-panel";

/**
 * The map's own edit, inspect, operate and delete dialogs, on the live network (`main`). Offered only
 * as `assetPageActions` allows (`gis:post` to change main, `gis:edit` to record, `gis:delete` to delete);
 * the procedures check again. After a delete the asset is gone, so go back to the register.
 */
export function AssetActions({ node, pipe, structure, permissions }: { node: NodeDto | null; pipe: PipeDto | null; structure: StructureDto | null; permissions: readonly string[] }) {
  const router = useRouter();
  const branch = "main";
  const back = () => router.push("/map/assets");
  if (node) {
    const a = assetPageActions({ kind: "node", nodeType: node.type, permissions });
    return (
      <div className="flex flex-wrap gap-2">
        {a.inspect && <Inspect assetId={node.id} current={node.condition} branch={branch} />}
        {a.operate && <Operate valve={node} branch={branch} />}
        {a.edit && <EditNode node={node} branch={branch} />}
        {a.remove && <Remove kind="node" id={node.id} versionId={node.versionId} name={node.name} branch={branch} onDone={back} />}
      </div>
    );
  }
  if (pipe) {
    const a = assetPageActions({ kind: "pipe", permissions });
    return (
      <div className="flex flex-wrap gap-2">
        {a.inspect && <Inspect assetId={pipe.id} current={pipe.condition} branch={branch} />}
        {a.edit && <EditPipe pipe={pipe} branch={branch} />}
        {a.remove && <Remove kind="pipe" id={pipe.id} versionId={pipe.versionId} name="this pipe" branch={branch} onDone={back} />}
      </div>
    );
  }
  if (structure) {
    const a = assetPageActions({ kind: "structure", permissions });
    return <div className="flex flex-wrap gap-2">{a.inspect && <Inspect assetId={structure.id} current={structure.condition} branch={branch} />}</div>;
  }
  return null;
}
