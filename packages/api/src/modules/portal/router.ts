import {customerIdentity, portalSession} from "@flowless/db/schema/portal";
import {and, eq} from "drizzle-orm";
import {z} from "zod";
import {procedureEnv} from "../../kernel/action-env";
import {router} from "../../trpc";
import {portalAccounts, portalCustomers} from "../accounts";
import {organizationTimeZone} from "../../kernel/regional";
import {readSetting} from "../../kernel/config-store";
import {documentsSetting} from "../../kernel/documents";
import {
    balances,
    claimInput,
    getBill,
    getPayment,
    listBills,
    listPayments,
    pageInput,
    payInput,
    paymentStatus,
    printBill,
    startPayment,
    statementInput,
    statementOf,
    submitClaim
} from "./customer";
import {CLAIM_REASONS, issueClaim, listClaims, revokeClaim} from "./claims";
import {announceCustomerPhoto, confirmCustomerPhoto, customerAnnounceInput} from "../../kernel/customer-files";
import {
    addCustomerNote,
    assignComplaint,
    assignInput,
    complaintCategories,
    createComplaint,
    createInput,
    complaintPhotos,
    getComplaint,
    linkCaseByStaff,
    linkInput,
    getMyComplaint,
    listComplaints,
    listMyComplaints,
    moveComplaint,
    noteInput,
    respondInput,
    respondToComplaint,
    staffListInput,
    statusInput
} from "./complaints";
import {disputeBillReading, disputeInput, listMyReadings, myMeters, submitInput, submitReading} from "./readings";
import {codeInput, normalizePhone, phoneInput, requestOtp, smsAvailable, startClaim, verifyOtp} from "./otp";
import {portalProcedures as p} from "./procedures";
import {revokeSessions} from "./session";
import {brandingInput, brandingOf, identitiesOf, setBranding, setIdentityStatus, unlinkIdentity} from "./staff";

const orgCode = z.string().trim().min(1).max(64);
const customerId = z.object({customerId: z.uuid()});
const reason = z.string().trim().min(3).max(300);

/** A phone for display: the last three digits only. */
const mask = (phone: string) => `${phone.slice(0, 3)}${"•".repeat(Math.max(0, phone.length - 6))}${phone.slice(-3)}`;

/**
 * The Portal router (U-01, U-04), mounted at `portal`. `public.*` is what the login page calls before anyone
 * is signed in (organization code in the input); `me` and `signOut` are for a signed-in customer; `branding`,
 * `claims` and `identities` are staff (`portal:manage`). Customers have no staff session, membership or
 * permission, and staff have no customer session: the two sets cannot call each other's procedures.
 */
export const portalRouter = router({
    public: router({
        /** The login page: branding, which sign-in methods the organization offers, and the zone its times are shown in (NF-33). */
        branding: p.gateway.input(z.object({orgCode})).query(async ({ctx}) => ({
            ...(await brandingOf(ctx.tx, ctx.organizationName)),
            smsSignIn: await smsAvailable(ctx),
            timeZone: await organizationTimeZone(ctx.tx),
            portalPdf: (await readSetting(ctx.tx, documentsSetting)).value.portalPdf,
        })),
        /** A one-time code to the phone (same answer for a known and an unknown number). */
        otpRequest: p.gateway.input(z.object({orgCode, phone: phoneInput})).mutation(async ({ctx, input}) =>
            requestOtp(ctx, {phone: await normalizePhone(ctx, input.phone), ip: ctx.clientIp}),
        ),
        /** Checks the code. `{ ok: false }` for every refusal; on success the session token (shown once; the web app puts it in a cookie). */
        otpVerify: p.gateway
            .input(z.object({orgCode, challengeId: z.uuid(), code: codeInput}))
            .mutation(({ctx, input}) => verifyOtp(ctx, {
                challengeId: input.challengeId,
                code: input.code,
                ip: ctx.clientIp
            })),
        /** A customer without a reachable phone redeems the code staff gave them. */
        claimStart: p.gateway
            .input(z.object({orgCode, code: codeInput, phone: phoneInput}))
            .mutation(({ctx, input}) => startClaim(ctx, {code: input.code, phoneTyped: input.phone, ip: ctx.clientIp})),
    }),

    /** Who is signed in, the customers they speak for and the accounts those customers hold or held. */
    me: p.customer.query(async ({ctx}) => {
        const [identity] = await ctx.tx.select({
            id: customerIdentity.id,
            phone: customerIdentity.phone,
            lastSignInAt: customerIdentity.lastSignInAt
        }).from(customerIdentity).where(eq(customerIdentity.id, ctx.customer.identityId));
        return {
            identity: {
                id: ctx.customer.identityId,
                phone: mask(identity?.phone ?? ctx.customer.phone),
                lastSignInAt: identity?.lastSignInAt ?? null
            },
            customers: await portalCustomers(ctx.tx, ctx.customer.customerIds),
            accounts: await portalAccounts(ctx.tx, ctx.customer.customerIds),
        };
    }),
    /** Ends this session (or every session of the identity). */
    signOut: p.customer.input(z.object({everywhere: z.boolean().default(false)}).optional()).mutation(async ({
                                                                                                                 ctx,
                                                                                                                 input
                                                                                                             }) => {
        if (input?.everywhere) await revokeSessions(ctx.tx, ctx.customer.identityId);
        else await ctx.tx.update(portalSession).set({revokedAt: new Date()}).where(and(eq(portalSession.id, ctx.customer.sessionId)));
        await ctx.audit({
            action: "portal.sign_out",
            subjectType: "portal_identity",
            subjectId: ctx.customer.identityId,
            after: {everywhere: input?.everywhere ?? false}
        });
        return {signedOut: true};
    }),

    branding: router({
        get: p.staffRead.query(({ctx}) => brandingOf(ctx.tx, "")),
        set: p.staffManage.input(brandingInput).mutation(({ctx, input}) => setBranding(procedureEnv(ctx), input)),
    }),
    claims: router({
        /** The code is in the answer once; only its hash is kept. */
        issue: p.staffManage
            .input(
                z.object({
                    customerId: z.uuid(),
                    reason: z.enum(CLAIM_REASONS).default("no_phone"),
                    ttlHours: z.number().int().min(1).max(720).optional()
                }))
            .mutation(({ctx, input}) => issueClaim(procedureEnv(ctx), input)),

        list: p.staffManage
            .input(customerId)
            .query(({ctx, input}) => listClaims(ctx, input.customerId)),
        revoke: p.staffManage
            .input(
                z.object({claimId: z.uuid()})).mutation(({ctx, input}) => revokeClaim(procedureEnv(ctx), input.claimId)
            ),
    }),
    identities: router({
        list: p.staffManage.input(customerId).query(({ctx, input}) => identitiesOf(ctx.tx, input.customerId)),
        unlink: p.staffManage.input(z.object({identityId: z.uuid(), customerId: z.uuid(), reason})).mutation(({
                                                                                                                  ctx,
                                                                                                                  input
                                                                                                              }) => unlinkIdentity(procedureEnv(ctx), input)),
        setStatus: p.staffManage.input(z.object({
            identityId: z.uuid(),
            status: z.enum(["active", "disabled"]),
            reason
        })).mutation(({ctx, input}) => setIdentityStatus(procedureEnv(ctx), input)),
    }),
    /** A signed-in customer's bills, statements and balances (U-04, B-11, B-17): their accounts and the periods they held them only. Needs Billing. */
    bills: router({
        list: p.customer.input(pageInput).query(({ctx, input}) => listBills(ctx, input)),
        get: p.customer.input(z.object({id: z.uuid()})).query(({ctx, input}) => getBill(ctx, input.id)),
        /** The bill as printable data (sender, billed-to, lines); a PDF is rendered from it. */
        print: p.customer.input(z.object({id: z.uuid()})).query(({ctx, input}) => printBill(ctx, input.id)),
        statement: p.customer.input(statementInput).query(({ctx, input}) => statementOf(ctx, input)),
        /** "My reading is different": the value on the dial, with a photo, against an issued bill. Needs Billing and Metering. */
        disputeReading: p.customer.input(disputeInput).mutation(({ctx, input}) => disputeBillReading(ctx, input)),
    }),
    accounts: router({
        /** Balance, due now and ageing per account. Needs Billing. */
        balance: p.customer.input(z.object({accountId: z.uuid().optional()}).optional()).query(({
                                                                                                    ctx,
                                                                                                    input
                                                                                                }) => balances(ctx, input?.accountId)),
    }),
    /** Payment history and receipts (P-10). Needs Payments. */
    payments: router({
        list: p.customer.input(pageInput).query(({ctx, input}) => listPayments(ctx, input)),
        get: p.customer.input(z.object({id: z.uuid()})).query(({ctx, input}) => getPayment(ctx, input.id)),
    }),
    /** Paying an account by M-Pesa push (P-01). Needs Payments. Card payments are not offered. */
    pay: router({
        initiate: p.customer.input(payInput).mutation(({ctx, input}) => startPayment(ctx, input)),
        status: p.customer.input(z.object({requestId: z.uuid()})).query(({
                                                                             ctx,
                                                                             input
                                                                         }) => paymentStatus(ctx, input.requestId)),
    }),
    /** The customer's own meter readings (M-03, M-11). Needs Metering. */
    readings: router({
        /** The meters they hold now, each with the last reading that stands for billing (read-only). */
        meters: p.customer.query(({ctx}) => myMeters(ctx)),
        submit: p.customer.input(submitInput).mutation(({ctx, input}) => submitReading(ctx, input)),
        /** What they sent, in plain words: received, under review or the outcome. */
        list: p.customer.input(z.object({
            accountId: z.uuid().optional(),
            limit: z.number().int().min(1).max(100).default(25)
        }).prefault({})).query(({ctx, input}) => listMyReadings(ctx, input)),
    }),
    /** Photos from the customer's phone, through the file service (dial photos, complaint photos). */
    uploads: router({
        announce: p.customer.input(customerAnnounceInput).mutation(({ctx, input}) => announceCustomerPhoto({
            tx: ctx.tx,
            organizationId: ctx.organizationId,
            identityId: ctx.customer.identityId,
            storage: ctx.storage
        }, input)),
        confirm: p.customer.input(z.object({id: z.uuid()})).mutation(({ctx, input}) => confirmCustomerPhoto({
            tx: ctx.tx,
            identityId: ctx.customer.identityId,
            storage: ctx.storage
        }, input.id)),
    }),
    /** The customer's complaints: send, follow up, read (their own only). */
    complaints: router({
        categories: p.customer.query(({ctx}) => complaintCategories(ctx)),
        create: p.customer.input(createInput).mutation(({ctx, input}) => createComplaint(ctx, input)),
        list: p.customer.input(z.object({limit: z.number().int().min(1).max(100).default(25)}).prefault({})).query(({
                                                                                                                        ctx,
                                                                                                                        input
                                                                                                                    }) => listMyComplaints(ctx, input)),
        get: p.customer.input(z.object({id: z.uuid()})).query(({ctx, input}) => getMyComplaint(ctx, input.id)),
        addNote: p.customer.input(noteInput).mutation(({ctx, input}) => addCustomerNote(ctx, input)),
    }),
    /** Staff handling of complaints (`portal:manage`, whole organization). */
    complaintDesk: router({
        list: p.staffManage.input(staffListInput.prefault({})).query(({
                                                                          ctx,
                                                                          input
                                                                      }) => listComplaints(procedureEnv(ctx), input)),
        get: p.staffManage.input(z.object({id: z.uuid()})).query(({
                                                                      ctx,
                                                                      input
                                                                  }) => getComplaint(procedureEnv(ctx), input.id)),
        assign: p.staffManage.input(assignInput).mutation(({ctx, input}) => assignComplaint(procedureEnv(ctx), input)),
        respond: p.staffManage.input(respondInput).mutation(({
                                                                 ctx,
                                                                 input
                                                             }) => respondToComplaint(procedureEnv(ctx), input)),
        /** Records that a case elsewhere (a dispute, a work order) carries this complaint on. Idempotent per kind and reference. */
        linkCase: p.staffManage.input(linkInput).mutation(({ctx, input}) => linkCaseByStaff(procedureEnv(ctx), input)),
        /** Short-lived download links for the photos on the complaint. */
        photos: p.staffManage.input(z.object({id: z.uuid()})).query(({
                                                                         ctx,
                                                                         input
                                                                     }) => complaintPhotos(procedureEnv(ctx), input.id, ctx.storage)),
        setStatus: p.staffManage.input(statusInput).mutation(({ctx, input}) => moveComplaint(procedureEnv(ctx), input)),
    }),
    /** "This transaction code was my payment" (P-07). Needs Payments. */
    claim: router({
        submit: p.customer.input(claimInput).mutation(({ctx, input}) => submitClaim(ctx, input)),
    }),
});

