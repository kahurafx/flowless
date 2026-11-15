import { ArrowLeftIcon, ClipboardCheckIcon, ShieldCheckIcon } from "lucide-react";
import Link from "next/link";
import { Suspense } from "react";
import { BatchStatusBadge } from "@/components/migration/badges";
import { DownloadButton } from "@/components/migration/download-button";
import { AutoRefresh, JobButton } from "@/components/migration/job-button";
import { PageHeader } from "@/components/shell/page-header";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { getImportBatch } from "@/data/migration";
import { formatWhen } from "@/lib/dates";
import { TIER_LABELS, commitProgress, entityLabel, nextStep } from "@/lib/migration-view";
import { dryRunAction, errorReportAction, validateBatchAction } from "../actions";
import { CommitDialog, RollbackDialog } from "./batch-dialogs";
import { MappingEditor } from "./mapping-editor";
import { UploadPanel } from "./upload-panel";

export const metadata = { title: "Import batch" };

export default function BatchRoute({ params }: PageProps<"/migration/[id]">) {
  return (
    <>
      <Button variant="ghost" className="-ml-2.5 mb-2" render={<Link href="/migration" />}>
        <ArrowLeftIcon />
        Data import
      </Button>
      <Suspense fallback={<Skeleton className="h-96" />}>
        <Batch params={params} />
      </Suspense>
    </>
  );
}

async function Batch({ params }: { params: PageProps<"/migration/[id]">["params"] }) {
  const { id } = await params;
  const d = await getImportBatch(id);
  const b = d.batch;
  const progress = commitProgress(b.counts);
  const mapEditable = d.can.run && (b.status === "staged" || b.status === "validated" || b.status === "dry_run_ready");
  const showMapping = b.status === "staged" || b.status === "validated" || b.status === "dry_run_ready";
  const entities = [...new Set(b.files.map((f) => f.entity))];
  const mappedEntities = entities.flatMap((entity) => {
    const template = d.templates.find((t) => t.entity === entity);
    if (!template) return [];
    return [{ entity, template, headers: [...new Set(b.files.filter((f) => f.entity === entity).flatMap((f) => f.headers))] }];
  });
  return (
    <>
      <AutoRefresh active={b.status === "committing"} />
      <PageHeader
        eyebrow="Import batch"
        title={b.name}
        description={
          <div className="mt-1 grid gap-1">
            <div className="flex flex-wrap items-center gap-2">
              <BatchStatusBadge status={b.status} />
              <span>{TIER_LABELS[b.tier]}</span>
            </div>
            <span>
              Started {formatWhen(b.createdAt, d.locale, d.timeZone)}
              {d.createdBy ? ` by ${d.createdBy}` : ""}. {nextStep(b.status, d.can, b.totals.errors)}
            </span>
          </div>
        }
        actions={
          <>
            {d.can.run && b.status === "staged" && <JobButton label="Validate" busyLabel="Validating..." success="Validating" icon={<ShieldCheckIcon />} run={validateBatchAction.bind(null, b.id)} />}
            {d.can.run && b.status === "validated" && <JobButton label="Run dry run" busyLabel="Working..." success="Dry run ready" icon={<ClipboardCheckIcon />} run={dryRunAction.bind(null, b.id)} />}
            {d.can.run && b.status === "dry_run_ready" && <CommitDialog batchId={b.id} errors={b.totals.errors} wouldCreate={b.totals.wouldCreate} skipped={b.totals.alreadyImported} resume={false} />}
            {d.can.run && b.status === "failed" && <CommitDialog batchId={b.id} errors={0} wouldCreate={0} skipped={0} resume />}
            {d.can.rollback && (b.status === "committed" || b.status === "failed") && <RollbackDialog batchId={b.id} />}
          </>
        }
      />

      {b.failureReason && (
        <p className="mb-4 rounded-lg bg-destructive/10 p-3 text-sm text-destructive" role="alert">
          {b.failureReason}
          {d.can.exceptions && (
            <>
              {" "}
              <Link href="/exceptions/queue?type=IMPORT_FAILURE" className="underline">
                See the exception
              </Link>
            </>
          )}
        </p>
      )}

      {b.status === "uploading" && d.can.run && <UploadPanel batchId={b.id} uploaded={d.uploaded} />}
      {b.status === "uploading" && !d.can.run && <p className="mb-4 rounded-lg bg-muted p-3 text-sm">Files are added by someone who can run data imports.</p>}

      {b.status === "committing" && (
        <section className="mb-6 rounded-xl border bg-card p-4" aria-label="Commit progress">
          <div className="flex items-baseline justify-between text-sm">
            <span className="font-medium">Committing</span>
            <span className="tabular text-muted-foreground">
              {progress.done} of {progress.total} rows ({progress.percent} %)
            </span>
          </div>
          <div className="mt-2 h-2 overflow-hidden rounded-full bg-muted" role="progressbar" aria-valuenow={progress.percent} aria-valuemin={0} aria-valuemax={100}>
            <div className="h-full bg-primary transition-[width]" style={{ width: `${progress.percent}%` }} />
          </div>
          <p className="mt-2 text-xs text-muted-foreground">Chunks commit one by one in dependency order. If the job stops, the batch shows as failed and Resume carries on from here.</p>
        </section>
      )}

      {b.counts.length > 0 && (
        <section className="mb-6" aria-label="Entities">
          <h2 className="mb-2 text-base font-semibold">{b.status === "committed" || b.status === "rolled_back" ? "Result" : b.status === "dry_run_ready" ? "Dry run: what a commit would do" : "Rows per table"}</h2>
          <div className="overflow-x-auto rounded-xl border bg-card">
            <Table>
              <TableHeader>
                <TableRow className="hover:bg-transparent">
                  <TableHead>Table</TableHead>
                  <TableHead className="text-right">Rows</TableHead>
                  <TableHead className="text-right">Would create</TableHead>
                  <TableHead className="text-right">Already imported</TableHead>
                  <TableHead className="text-right">Errors</TableHead>
                  <TableHead className="text-right">Committed</TableHead>
                  <TableHead className="text-right">Skipped</TableHead>
                  <TableHead className="text-right">Failed</TableHead>
                  <TableHead className="text-right">Rolled back</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {b.counts.map((c) => (
                  <TableRow key={c.entity}>
                    <TableCell className="font-medium">{c.label}</TableCell>
                    <TableCell className="tabular text-right">{c.total}</TableCell>
                    <TableCell className="tabular text-right">{c.wouldCreate}</TableCell>
                    <TableCell className="tabular text-right">{c.alreadyImported}</TableCell>
                    <TableCell className={`tabular text-right ${c.errors ? "font-medium text-destructive" : ""}`}>{c.errors}</TableCell>
                    <TableCell className="tabular text-right">{c.committed}</TableCell>
                    <TableCell className="tabular text-right">{c.skipped}</TableCell>
                    <TableCell className={`tabular text-right ${c.failed ? "font-medium text-destructive" : ""}`}>{c.failed}</TableCell>
                    <TableCell className="tabular text-right">{c.rolledBack}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        </section>
      )}

      {b.files.length > 0 && (
        <section className="mb-6" aria-label="Files read">
          <h2 className="mb-2 text-base font-semibold">Files read</h2>
          <div className="overflow-x-auto rounded-xl border bg-card">
            <Table>
              <TableHeader>
                <TableRow className="hover:bg-transparent">
                  <TableHead>File</TableHead>
                  <TableHead>Table found</TableHead>
                  <TableHead className="text-right">Part</TableHead>
                  <TableHead className="text-right">Rows</TableHead>
                  <TableHead>Columns</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {b.files.map((f) => (
                  <TableRow key={f.id}>
                    <TableCell>
                      {f.fileName}
                      {f.sourceName && f.sourceName !== f.fileName && <span className="block text-xs text-muted-foreground">{f.sourceName}</span>}
                    </TableCell>
                    <TableCell>{entityLabel(f.entity)}</TableCell>
                    <TableCell className="tabular text-right">{f.part}</TableCell>
                    <TableCell className="tabular text-right">{f.rowCount}</TableCell>
                    <TableCell className="max-w-md truncate text-muted-foreground">{f.headers.join(", ")}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        </section>
      )}

      {showMapping && mappedEntities.length > 0 && (
        <section className="mb-6" aria-label="Column mapping">
          <h2 className="mb-1 text-base font-semibold">Column mapping</h2>
          <p className="mb-2 text-sm text-muted-foreground">Template columns were matched to the files&apos; headers by name. Changing a mapping sends the batch back to validation.{mapEditable ? "" : " You can look but not change it."}</p>
          <div className="grid gap-2">
            {mappedEntities.map((m) => (
              <MappingEditor
                key={`${m.entity}:${JSON.stringify(b.mappings[m.entity] ?? {})}`}
                batchId={b.id}
                entity={m.entity}
                label={m.template.label}
                columns={m.template.columns}
                headers={m.headers}
                initial={b.mappings[m.entity] ?? {}}
                readOnly={!mapEditable}
              />
            ))}
          </div>
        </section>
      )}

      {b.errorCount > 0 && (
        <section aria-label="Errors">
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-base font-semibold">
              Errors <span className="tabular text-muted-foreground">{b.errorCount}</span>
            </h2>
            <DownloadButton label="Error report (CSV)" load={errorReportAction.bind(null, b.id)} />
          </div>
          <div className="overflow-x-auto rounded-xl border bg-card">
            <Table>
              <TableHeader>
                <TableRow className="hover:bg-transparent">
                  <TableHead>Table</TableHead>
                  <TableHead className="text-right">Row</TableHead>
                  <TableHead>Legacy ID</TableHead>
                  <TableHead>Column</TableHead>
                  <TableHead>Problem</TableHead>
                  <TableHead>Found at</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {d.errors.map((e, i) => (
                  <TableRow key={i}>
                    <TableCell>{e.entity ? entityLabel(e.entity) : "File"}</TableCell>
                    <TableCell className="tabular text-right">{e.sourceRow ?? "—"}</TableCell>
                    <TableCell>{e.legacyId ?? "—"}</TableCell>
                    <TableCell>{e.column ?? "—"}</TableCell>
                    <TableCell className="max-w-lg">{e.message}</TableCell>
                    <TableCell className="text-muted-foreground">{e.stage}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
          {b.errorCount > d.errors.length && <p className="mt-2 text-sm text-muted-foreground">The first {d.errors.length} are shown. The CSV has all {b.errorCount}.</p>}
        </section>
      )}
    </>
  );
}
