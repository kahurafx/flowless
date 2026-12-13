import {AlertCircleIcon, CheckCircle2Icon, ClockIcon, InfoIcon, XCircleIcon} from "lucide-react";
import Link from "next/link";
import type {ComponentProps, ReactNode} from "react";
import {downloadHref} from "@/lib/pdf-href";
import {cn} from "@/lib/utils";

/*
 * Plain, server-renderable building blocks for the customer portal (NF-42). No component library: small
 * bundles for slow phones, native controls (labels, inputs, selects) that assistive technology knows,
 * a visible focus ring on every control, 44px minimum targets and a status never told by colour alone.
 */

export const focusRing = "outline-none focus-visible:ring-3 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background";
const control = "block min-h-11 w-full rounded-lg border border-input bg-card px-3 py-2 text-base text-foreground placeholder:text-muted-foreground aria-[invalid=true]:border-destructive aria-[invalid=true]:border-2";

export function PageTitle({children, lead}: { children: ReactNode; lead?: ReactNode }) {
    return (
        <div className="mb-5 flex flex-col gap-1.5">
            <h1 id="page-title" tabIndex={-1} className="text-2xl font-semibold tracking-tight outline-none">
                {children}
            </h1>
            {lead ? <p className="text-base text-muted-foreground">{lead}</p> : null}
        </div>
    );
}

export const tile = "rounded-3xl bg-card p-5 text-card-foreground shadow-[0_1px_2px_rgb(0_0_0/0.04),0_12px_32px_-16px_rgb(0_0_0/0.16)] contrast-more:outline contrast-more:outline-border";

export function Card({children, className, ...rest}: ComponentProps<"section">) {
    return <section className={cn(tile, className)} {...rest}>{children}</section>;
}

export function SectionHeading({children, id}: { children: ReactNode; id?: string }) {
    return (
        <h2 id={id} className="mb-3 text-lg font-semibold">
            {children}
        </h2>
    );
}

/** A form-level message. `role=alert` makes it announce when it appears. */
export function FormAlert({children, tone = "error", id}: {
    children: ReactNode;
    tone?: "error" | "info" | "success";
    id?: string
}) {

    if (!children) return null;
    const Icon = tone === "error" ? AlertCircleIcon : tone === "success" ? CheckCircle2Icon : InfoIcon;
    const color = tone === "error" ? "bg-destructive/10 text-destructive" : tone === "success" ? "bg-success/10 text-success" : "bg-info/10 text-info";

    return (
        <div
            id={id}
            role={tone === "error" ? "alert" : "status"}
            className={cn("flex items-start gap-2 rounded-2xl p-4 text-base", color)}
        >
            <Icon aria-hidden className="mt-0.5 size-5 shrink-0"/>
            <p className="text-foreground">{children}</p>
        </div>
    );
}

interface FieldProps {
    id: string;
    label: string;
    hint?: string | undefined;
    error?: string | undefined;
    optionalText?: string | undefined;
}

function describedBy(id: string, hint?: string, error?: string) {
    return [hint ? `${id}-hint` : null, error ? `${id}-error` : null].filter(Boolean).join(" ") || undefined;
}

function FieldFrame({id, label, hint, error, optionalText, children}: FieldProps & { children: ReactNode }) {
    return (
        <div className="flex flex-col gap-1.5">
            <label htmlFor={id} className="text-base font-medium">
                {label}
                {optionalText ? <span className="font-normal text-muted-foreground"> ({optionalText})</span> : null}
            </label>
            {children}
            {hint ? (
                <p id={`${id}-hint`} className="text-sm text-muted-foreground">
                    {hint}
                </p>
            ) : null}
            {error ? (
                <p id={`${id}-error`} className="flex items-start gap-1.5 text-sm font-medium text-destructive">
                    <AlertCircleIcon aria-hidden className="mt-0.5 size-4 shrink-0"/>
                    <span>{error}</span>
                </p>
            ) : null}
        </div>
    );
}

export function TextField(
    {
        id,
        label,
        hint,
        error,
        optionalText,
        className,
        ...input
    }: FieldProps & Omit<ComponentProps<"input">, "id">) {
    return (
        <FieldFrame id={id} label={label} hint={hint} error={error} optionalText={optionalText}>
            <input id={id} aria-invalid={error ? true : undefined} aria-describedby={describedBy(id, hint, error)}
                   className={cn(control, focusRing, className)} {...input} />
        </FieldFrame>
    );
}

export function TextAreaField(
    {
        id,
        label,
        hint,
        error,
        optionalText,
        className,
        ...input
    }: FieldProps & Omit<ComponentProps<"textarea">, "id">) {
    return (
        <FieldFrame id={id} label={label} hint={hint} error={error} optionalText={optionalText}>
            <textarea id={id} rows={4} aria-invalid={error ? true : undefined}
                      aria-describedby={describedBy(id, hint, error)}
                      className={cn(control, focusRing, "min-h-28", className)} {...input} />
        </FieldFrame>
    );
}

export function SelectField(
    {
        id,
        label,
        hint,
        error,
        optionalText,
        className,
        children,
        ...input
    }: FieldProps & Omit<ComponentProps<"select">, "id">) {
    return (
        <FieldFrame id={id} label={label} hint={hint} error={error} optionalText={optionalText}>
            <select id={id} aria-invalid={error ? true : undefined} aria-describedby={describedBy(id, hint, error)}
                    className={cn(control, focusRing, className)} {...input}>
                {children}
            </select>
        </FieldFrame>
    );
}

const buttonBase = cn("inline-flex min-h-11 min-w-11 items-center justify-center gap-2 rounded-full px-5 py-2 text-base font-medium disabled:opacity-60", focusRing);
const variants = {
    primary: "bg-[var(--portal-brand)] text-[var(--portal-brand-text)] hover:opacity-90",
    secondary: "bg-foreground/[0.07] text-foreground hover:bg-foreground/[0.12]",
    quiet: "text-foreground underline underline-offset-4 hover:bg-foreground/[0.07]",
} as const;

export function ButtonLink({href, variant = "secondary", className, children, ...rest}: {
    href: string;
    variant?: keyof typeof variants
} & Omit<ComponentProps<typeof Link>, "href">) {
    return (
        <Link href={href} className={cn(buttonBase, variants[variant], className)} {...rest}>
            {children}
        </Link>
    );
}

/** Preview (a new tab) and download of a PDF route. Plain links: `next/link` would prefetch and create the file unasked. */
export function PdfLinks({href, preview, download}: { href: string; preview: string; download: string }) {
    const cls = cn(buttonBase, variants.secondary, "print:hidden");
    return (
        <>
            <a href={href} target="_blank" rel="noopener" className={cls}>
                {preview}
            </a>
            <a href={downloadHref(href)} className={cls}>
                {download}
            </a>
        </>
    );
}

export function Button({variant = "primary", className, ...rest}: {
    variant?: keyof typeof variants
} & ComponentProps<"button">) {
    return <button className={cn(buttonBase, variants[variant], className)} {...rest} />;
}

/** A link that reads as text but still has a 44px target. */
export function TextLink({className, ...rest}: ComponentProps<typeof Link>) {
    return <Link
        className={cn("inline-flex min-h-11 items-center font-medium text-primary underline underline-offset-4", focusRing, className)} {...rest} />;
}

type Tone = "good" | "warn" | "bad" | "wait" | "neutral";
const TONES: Record<Tone, { cls: string; Icon: typeof InfoIcon }> = {
    good: {cls: "bg-success/10 text-success", Icon: CheckCircle2Icon},
    warn: {cls: "bg-warning/10 text-warning", Icon: AlertCircleIcon},
    bad: {cls: "bg-destructive/10 text-destructive", Icon: XCircleIcon},
    wait: {cls: "bg-info/10 text-info", Icon: ClockIcon},
    neutral: {cls: "bg-foreground/[0.07] text-muted-foreground", Icon: InfoIcon},
};

/** A status: always an icon and words, colour only reinforces. */
export function StatusPill({tone, children}: { tone: Tone; children: ReactNode }) {
    const {cls, Icon} = TONES[tone];
    return (
        <span
            className={cn("inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-sm font-medium", cls)}
        >
          <Icon aria-hidden className="size-4 shrink-0"/>
          <span className="text-foreground">{children}</span>
        </span>
    );
}

/** A description list row for key facts. */
export function Fact({label, children}: { label: string; children: ReactNode }) {
    return (
        <div className="flex flex-col gap-0.5 py-2 sm:flex-row sm:items-baseline sm:justify-between sm:gap-4">
            <dt className="text-sm text-muted-foreground">{label}</dt>
            <dd className="text-base font-medium sm:text-right">{children}</dd>
        </div>
    );
}

export function EmptyState({ children }: { children: ReactNode }) {
    return <p className={cn(tile, "text-base text-muted-foreground")}>{children}</p>;
}
