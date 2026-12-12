"use client";

import type {FlatBasis, TariffType} from "@flowless/shared-types";
import {ChevronDownIcon, FlaskConicalIcon} from "lucide-react";
import {useState, useTransition} from "react";
import {toast} from "sonner";
import {simulateTariffAction} from "@/app/(staff)/tariffs/actions";
import {FieldSelect} from "@/components/field-select";
import {MoneyText} from "@/components/money-text";
import {Badge} from "@/components/ui/badge";
import {Button} from "@/components/ui/button";
import {
    Dialog,
    DialogContent,
    DialogDescription,
    DialogHeader,
    DialogTitle,
    DialogTrigger,
} from "@/components/ui/dialog";
import {Input} from "@/components/ui/input";
import {Label} from "@/components/ui/label";
import {Textarea} from "@/components/ui/textarea";
import type {SimulationOptions} from "@/data/billing-ops";
import {ACCOUNT_UNAVAILABLE} from "@/lib/account-label";
import {asMoney} from "@/lib/billing-view";
import {readableMessage} from "@/lib/error-message";
import {deltaDirection, percentChange, selectionProblem} from "@/lib/simulation-view";
import {parseDraft, type ContentDraft} from "@/lib/tariff-content";

type Outcome = Extract<Awaited<ReturnType<typeof simulateTariffAction>>, { error: null }>["data"];

/**
 * T-06: "What would this do to real bills?" Prices each chosen account's last billed consumption
 * spans under the draft and under the tariff in force, and shows the totals and the accounts that
 * move most. Nothing is written. It sits inside the tariff form, so it has no form of its own.
 */
export function SimulateDialog({
                                   type,
                                   flatBasis,
                                   draft,
                                   currency,
                                   options,
                               }: {
    type: TariffType;
    flatBasis: FlatBasis;
    draft: ContentDraft;
    currency: string;
    options: SimulationOptions;
}) {
    const [open, setOpen] = useState(false);
    const [routeId, setRouteId] = useState("");
    const [categoryId, setCategoryId] = useState("");
    const [accountNumbers, setAccountNumbers] = useState("");
    const [spans, setSpans] = useState("3");
    const [showAccounts, setShowAccounts] = useState(false);
    const [outcome, setOutcome] = useState<Outcome | null>(null);
    const [stale, setStale] = useState(false);
    const [pending, start] = useTransition();

    const check = type === "flat_rate" ? null : parseDraft(draft, {type, flatBasis: "none"}, currency);
    const hasSelectionProblem = selectionProblem({routeId, categoryId, accountNumbers}) !== null;
    const accountCount = accountNumbers
        .split(/[\n,]+/)
        .map((s) => s.trim())
        .filter(Boolean).length;

    const money = (n: bigint) => (
        <MoneyText value={asMoney(n, options.currency)} locale={options.locale} tone="plain"/>
    );

    const markDirty = () => {
        if (outcome) setStale(true);
    };

    const run = () =>
        start(async () => {
            const result = await simulateTariffAction({
                type,
                flatBasis,
                draft,
                routeId,
                categoryId,
                accountNumbers,
                spans: Number.parseInt(spans, 10) || 3,
            });
            if (result.error !== null) {
                setOutcome(null);
                setStale(false);
                return void toast.error(readableMessage(result.error));
            }
            setOutcome(result.data);
            setStale(false);
        });

    const pct = outcome ? percentChange(outcome.totals.current, outcome.totals.draft) : null;

    return (
        <Dialog
            open={open}
            onOpenChange={(next) => {
                setOpen(next);
                if (!next) {
                    setRouteId("");
                    setCategoryId("");
                    setAccountNumbers("");
                    setSpans("3");
                    setShowAccounts(false);
                    setOutcome(null);
                    setStale(false);
                }
            }}
        >
            <DialogTrigger
                render={
                    <Button
                        type="button"
                        variant="outline"
                        disabled={type === "flat_rate"}
                        title={type === "flat_rate" ? "A flat-rate tariff does not price consumption" : undefined}
                    />
                }
            >
                <FlaskConicalIcon/>
                Simulate on real bills
            </DialogTrigger>

            <DialogContent className="flex max-h-[88vh] flex-col gap-0 overflow-hidden p-0 sm:max-w-2xl">
                <DialogHeader className="shrink-0 border-b px-6 pt-5 pb-4 pr-12">
                    <DialogTitle className="text-lg font-semibold tracking-tight">
                        Simulate this tariff
                    </DialogTitle>
                    <DialogDescription className="text-sm font-normal leading-relaxed">
                        Prices the last billed consumption spans of the accounts you choose, under this draft and
                        under the tariff in force then. Nothing is saved or billed.
                    </DialogDescription>
                </DialogHeader>

                <div className="min-h-0 flex-1 overflow-y-auto">
                    {/* Stage 1: Configuration */}
                    <div className="grid gap-4 px-6 py-5">
                        {check && !check.ok && (
                            <p className="rounded-lg bg-warning/10 p-3 text-sm font-medium text-warning">
                                The draft is not valid yet: {check.problems.join(". ")}
                            </p>
                        )}

                        <div className="grid gap-3 sm:grid-cols-[1fr_1fr_8.5rem]">
                            <div className="grid gap-1.5">
                                <Label htmlFor="sim-route" className="text-xs font-medium">
                                    Route
                                </Label>
                                <FieldSelect
                                    id="sim-route"
                                    value={routeId}
                                    onChange={(v) => {
                                        setRouteId(v);
                                        markDirty();
                                    }}
                                    options={options.routes}
                                    placeholder="Any route"
                                    none="Any route"
                                />
                            </div>

                            <div className="grid gap-1.5">
                                <Label htmlFor="sim-category" className="text-xs font-medium">
                                    Tariff Category
                                </Label>
                                {options.categories.length > 0 ? (
                                    <FieldSelect
                                        id="sim-category"
                                        value={categoryId}
                                        onChange={(v) => {
                                            setCategoryId(v);
                                            markDirty();
                                        }}
                                        options={options.categories}
                                        placeholder="Any category"
                                        none="Any category"
                                    />
                                ) : (
                                    <p className="pt-2 text-xs font-normal text-muted-foreground">
                                        Categories need permission to read tariffs.
                                    </p>
                                )}
                            </div>

                            <div className="grid gap-1.5">
                                <Label htmlFor="sim-spans" className="text-xs font-medium">
                                    Billed spans
                                </Label>
                                <Input
                                    id="sim-spans"
                                    value={spans}
                                    onChange={(e) => {
                                        setSpans(e.target.value);
                                        markDirty();
                                    }}
                                    inputMode="numeric"
                                    aria-label="Billed spans per account"
                                    className="tabular-nums"
                                />
                            </div>
                        </div>

                        <div className="grid gap-2">
                            <button
                                type="button"
                                onClick={() => setShowAccounts((prev) => !prev)}
                                aria-expanded={showAccounts}
                                aria-controls="sim-accounts-panel"
                                className="inline-flex w-fit items-center gap-1.5 text-xs font-medium text-muted-foreground transition-opacity hover:opacity-80"
                            >
                                <ChevronDownIcon
                                    className={`size-3.5 transition-transform duration-150 ${showAccounts ? "rotate-180" : ""}`}
                                />
                                <span>
                                    Filter specific account numbers (optional)
                                    {accountCount > 0 && (
                                        <span className="ml-1 font-semibold tabular-nums">
                                            ({accountCount})
                                        </span>
                                    )}
                                </span>
                            </button>

                            {showAccounts && (
                                <div id="sim-accounts-panel" className="grid gap-1.5">
                                    <Textarea
                                        id="sim-accounts"
                                        value={accountNumbers}
                                        onChange={(e) => {
                                            setAccountNumbers(e.target.value);
                                            markDirty();
                                        }}
                                        rows={2}
                                        placeholder="Separated by commas or new lines"
                                        className="resize-none"
                                    />
                                </div>
                            )}
                        </div>

                        <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
                            <p className="text-xs font-normal text-muted-foreground">
                                {hasSelectionProblem
                                    ? "Choose a route, category, or specific accounts to simulate."
                                    : stale
                                        ? "Parameters changed — run again to refresh results."
                                        : "Uses the most recent billed spans per matching account."}
                            </p>
                            <Button
                                type="button"
                                onClick={run}
                                disabled={pending || !check?.ok || hasSelectionProblem}
                                className="min-w-36 font-medium transition-transform active:scale-[0.98]"
                            >
                                {pending ? "Pricing…" : outcome ? "Re-run simulation" : "Run simulation"}
                            </Button>
                        </div>
                    </div>

                    {/* Stage 2: Simulation Results */}
                    {outcome && (
                        <div
                            className={`grid gap-5 border-t px-6 py-5 text-sm transition-opacity duration-150 ${
                                stale ? "opacity-60" : "opacity-100"
                            }`}
                            aria-live="polite"
                        >
                            {/* Scope summary */}
                            <div className="flex flex-wrap items-center justify-between gap-2">
                                <div className="flex flex-wrap items-center gap-2">
                                    <Badge variant="secondary" className="font-medium tabular-nums">
                                        {outcome.totals.accounts} accounts
                                    </Badge>
                                    <Badge
                                        variant={outcome.totals.affected > 0 ? "warning" : "outline"}
                                        className="font-medium tabular-nums"
                                    >
                                        {outcome.totals.affected} would change
                                    </Badge>
                                    <Badge variant="outline" className="font-normal tabular-nums">
                                        {outcome.totals.spans} spans priced
                                    </Badge>
                                    {outcome.truncated && (
                                        <Badge variant="warning" className="font-medium tabular-nums">
                                            First {outcome.cap} accounts only
                                        </Badge>
                                    )}
                                </div>

                                {outcome.totals.skippedSpans > 0 && (
                                    <span className="text-xs font-normal text-muted-foreground tabular-nums">
                                        {outcome.totals.skippedSpans} skipped (no tariff in force or no category)
                                    </span>
                                )}
                            </div>

                            {/* KPI strip — weight and scale elevate Draft & Change over baselines */}
                            <div className="grid gap-2">
                                <dl className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
                                    <div
                                        className="rounded-lg border px-3 py-2.5"
                                        title="Historical billed amount across the sampled spans"
                                    >
                                        <dt className="text-xs font-normal text-muted-foreground">Billed</dt>
                                        <dd className="mt-1 text-sm font-medium tabular-nums">
                                            {money(outcome.totals.billed)}
                                        </dd>
                                    </div>

                                    <div
                                        className="rounded-lg border px-3 py-2.5"
                                        title="Sampled spans repriced under the tariff currently in force"
                                    >
                                        <dt className="text-xs font-normal text-muted-foreground">In force</dt>
                                        <dd className="mt-1 text-sm font-medium tabular-nums">
                                            {money(outcome.totals.current)}
                                        </dd>
                                    </div>

                                    <div className="rounded-lg border px-3 py-2.5">
                                        <dt className="text-xs font-medium text-muted-foreground">Draft</dt>
                                        <dd className="mt-1 text-sm font-semibold tabular-nums">
                                            {money(outcome.totals.draft)}
                                        </dd>
                                    </div>

                                    <div className="rounded-lg border px-3 py-2.5">
                                        <dt className="flex items-baseline justify-between gap-1 text-xs font-medium text-muted-foreground">
                                            <span>Change</span>
                                            {pct && (
                                                <span className="font-semibold tabular-nums">{pct}</span>
                                            )}
                                        </dt>
                                        <dd className="mt-1 text-sm font-bold tabular-nums">
                                            {money(outcome.totals.delta)}
                                        </dd>
                                    </div>
                                </dl>

                                <p className="text-xs font-normal text-muted-foreground">
                                    Consumption only: standing charges, fees and flat rates are not priced.
                                    {!pct && " Percentage change against the tariff in force is not available."}
                                </p>
                            </div>

                            {/* Breakdown table */}
                            {outcome.topMovers.length > 0 && (
                                <div className="grid gap-2">
                                    <div className="flex items-baseline justify-between gap-2">
                                        <h3 className="text-sm font-semibold tracking-tight">
                                            Accounts that move most
                                        </h3>
                                        <span className="text-xs font-normal text-muted-foreground tabular-nums">
                                            Top {outcome.topMovers.length} of {outcome.totals.accounts}
                                        </span>
                                    </div>

                                    <div className="overflow-hidden rounded-lg border">
                                        <div className="grid grid-cols-[minmax(4.5rem,0.9fr)_1fr_1fr_auto] items-center gap-3 border-b px-3 py-2 text-xs font-medium text-muted-foreground">
                                            <span>Account</span>
                                            <span className="text-right">In force</span>
                                            <span className="text-right">Draft</span>
                                            <span className="min-w-24 text-right">Change</span>
                                        </div>

                                        <ul className="divide-y">
                                            {outcome.topMovers.map((m) => (
                                                <li
                                                    key={m.accountId}
                                                    className="grid grid-cols-[minmax(4.5rem,0.9fr)_1fr_1fr_auto] items-center gap-3 px-3 py-2 text-sm"
                                                >
                                                    <span className="truncate font-semibold tabular-nums">
                                                        {outcome.labels[m.accountId]?.number ?? ACCOUNT_UNAVAILABLE}
                                                    </span>
                                                    <span className="text-right font-normal text-muted-foreground tabular-nums">
                                                        {money(m.current)}
                                                    </span>
                                                    <span className="text-right font-medium tabular-nums">
                                                        {money(m.draft)}
                                                    </span>
                                                    <div className="flex min-w-24 justify-end">
                                                        <Badge
                                                            variant={
                                                                deltaDirection(m.delta) === "up"
                                                                    ? "warning"
                                                                    : deltaDirection(m.delta) === "down"
                                                                        ? "success"
                                                                        : "outline"
                                                            }
                                                            className="font-semibold tabular-nums"
                                                        >
                                                            {money(m.delta)}
                                                        </Badge>
                                                    </div>
                                                </li>
                                            ))}
                                        </ul>
                                    </div>
                                </div>
                            )}
                        </div>
                    )}
                </div>
            </DialogContent>
        </Dialog>
    );
}