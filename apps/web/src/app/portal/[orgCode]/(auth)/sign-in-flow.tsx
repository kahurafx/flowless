"use client";

import {useActionState, useEffect, useRef, useState, type ReactNode} from "react";
import {Button, FormAlert, TextField, TextLink} from "@/components/portal/ui";
import {portalPath} from "@/lib/portal/paths";
import type {Lang} from "@/lib/portal/format";
import {t} from "@/lib/portal/i18n";
import {signInAction} from "./actions";
import {START_STATE} from "./sign-in-state";

/**
 * Phone entry, then the code (and the claim-code path, which only adds the code field). One form per
 * step, so a keyboard or screen reader user never meets a hidden control; the page works as a plain
 * form post without scripts, and the resend countdown is the only thing that needs them.
 */
export function SignInFlow({orgCode, lang, mode}: { orgCode: string; lang: Lang; mode: "phone" | "claim" }) {
    const [state, action, pending] = useActionState(signInAction, START_STATE);

    const heading = useRef<HTMLParagraphElement>(null);

    // After a step changes, move the screen reader to the new instructions.
    useEffect(() => {
        if (state.step === "code") heading.current?.focus();
    }, [state.step]);

    const hidden = (
        <>
            <input type="hidden" name="orgCode" value={orgCode}/>
            <input type="hidden" name="mode" value={mode}/>
        </>
    );

    if (state.step === "code") {
        return (
            <div className="flex flex-col gap-4">
                <p ref={heading} tabIndex={-1} className="text-base outline-none">
                    {state.notice}
                </p>
                <form action={action} className="flex flex-col gap-4" noValidate>
                    {hidden}
                    <input type="hidden" name="intent" value="verify"/>
                    <input type="hidden" name="challengeId" value={state.challengeId ?? ""}/>
                    <input type="hidden" name="phone" value={state.phone}/>
                    <input type="hidden" name="claimCode" value={state.claimCode}/>
                    <input type="hidden" name="resendAt" value={state.resendAt ?? ""}/>

                    <FormAlert>{state.error}</FormAlert>


                    <TextField
                        id="code"
                        name="code"
                        label={t(lang, "signin.code")}
                        hint={t(lang, "signin.codeHint")}
                        error={state.fields.code}
                        inputMode="numeric"
                        autoComplete="one-time-code"
                        pattern="[0-9]*"
                        maxLength={8}
                        required
                        autoFocus
                        className="text-center text-2xl tracking-[0.4em]"
                    />
                    <Button type="submit" disabled={pending}>
                        {pending ? t(lang, "signin.verifying") : t(lang, "signin.verify")}
                    </Button>
                </form>
                <ResendForm
                    key={state.resendAt ?? 0}
                    action={action}
                    hidden={hidden}
                    phone={state.phone}
                    claimCode={state.claimCode}
                    resendAt={state.resendAt}
                    pending={pending}
                    lang={lang}
                />
                <TextLink href={portalPath(orgCode, mode === "claim" ? "/claim" : "/sign-in")} prefetch={false}>
                    {t(lang, "signin.changePhone")}
                </TextLink>
            </div>
        );
    }

    return (
        <form action={action} className="flex flex-col gap-4" noValidate>
            {hidden}
            <input type="hidden" name="intent" value="request"/>
            <FormAlert>{state.error}</FormAlert>
            {mode === "claim" ?
                (
                    <TextField
                        id="claimCode"
                        name="claimCode"
                        label={t(lang, "claim.code")}
                        hint={t(lang, "claim.codeHint")}
                        error={state.fields.claim} autoComplete="off"
                        autoCapitalize="characters"
                        spellCheck={false}
                        defaultValue={state.claimCode}
                        required
                    />
                ) : null
            }

            <TextField
                id="phone"
                name="phone"
                type="tel"
                label={t(lang, mode === "claim" ? "claim.phone" : "signin.phone")}
                hint={t(lang, "signin.phoneHint")}
                error={state.fields.phone}
                inputMode="tel"
                autoComplete="tel"
                required
                defaultValue={state.phone}
            />
            <Button type="submit" disabled={pending}>
                {pending ? t(lang, "signin.sending") : t(lang, mode === "claim" ? "claim.submit" : "signin.sendCode")}
            </Button>
        </form>
    );
}

/** The resend button and its cooldown. Keyed on the time of the last send, so it starts a fresh countdown for each code. */
function ResendForm({action, hidden, phone, claimCode, resendAt, pending, lang}: {
    action: (form: FormData) => void;
    hidden: ReactNode;
    phone: string;
    claimCode: string;
    resendAt: number | null;
    pending: boolean;
    lang: Lang
}) {

    const [now, setNow] = useState(() => Date.now());

    useEffect(() => {
        const timer = setInterval(() => setNow(Date.now()), 1000);
        return () => clearInterval(timer);
    }, []);

    const wait = resendAt === null ? 0 : Math.max(0, Math.ceil((resendAt - now) / 1000));

    return (
        <form action={action} className="flex flex-col gap-2">
            {hidden}
            <input type="hidden" name="intent" value="request"/>
            <input type="hidden" name="phone" value={phone}/>
            <input type="hidden" name="claimCode" value={claimCode}/>
            <Button type="submit" variant="secondary" disabled={pending || wait > 0}>
                {t(lang, "signin.resend")}
            </Button>
            {/* Not a live region: a ticking announcement every second would drown the screen reader. */}
            <p className="text-sm text-muted-foreground">{wait > 0 ? t(lang, "signin.resendIn", {seconds: wait}) : null}</p>
        </form>
    );
}
