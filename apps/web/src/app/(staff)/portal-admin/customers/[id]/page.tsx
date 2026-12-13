import {ArrowLeftIcon} from "lucide-react";
import Link from "next/link";
import {Suspense} from "react";
import {PageHeader} from "@/components/shell/page-header";
import {Badge} from "@/components/ui/badge";
import {Button} from "@/components/ui/button";
import {Skeleton} from "@/components/ui/skeleton";
import {Table, TableBody, TableCell, TableHead, TableHeader, TableRow} from "@/components/ui/table";
import {getPortalCustomer} from "@/data/portal";
import {formatWhen} from "@/lib/dates";
import {
    CLAIM_REASON_LABELS,
    CLAIM_STATUS_LABELS,
    CLAIM_STATUS_TONES,
    IDENTITY_STATUS_LABELS,
    IDENTITY_STATUS_TONES,
    LINK_VIA_LABELS,
    portalSignInPath
} from "@/lib/portal-view";
import {IssueClaimDialog, RevokeClaimButton} from "./claim-panel";
import {IdentityStatusDialog, UnlinkIdentityDialog} from "./identity-actions";

export const metadata = {title: "Portal access"};

export default function PortalCustomerPage({params}: PageProps<"/portal-admin/customers/[id]">) {
    return (
        <>
            <Button variant="ghost" className="-ml-2.5 mb-2" render={<Link href="/portal-admin"/>}>
                <ArrowLeftIcon/>
                Customer portal
            </Button>
            <Suspense fallback={<Skeleton className="h-96"/>}>
                <Access params={params}/>
            </Suspense>
        </>
    );
}

const mask = (phone: string) => `${phone.slice(0, 4)}${"•".repeat(Math.max(0, phone.length - 7))}${phone.slice(-3)}`;

async function Access({params}: { params: PageProps<"/portal-admin/customers/[id]">["params"] }) {
    const {id} = await params;
    const d = await getPortalCustomer(id);
    const when = (x: Date | string) => formatWhen(x, d.locale, d.timeZone);
    const signInUrl = `${d.origin}${portalSignInPath(d.orgCode)}`;
    return (
        <>
            <PageHeader
                eyebrow="Portal access"
                title={d.customer.name}
                description={
                    <>
                        Phones that can sign in for this customer and the claim codes issued for them.{" "}
                        <Link href={`/accounts/customers/${d.customer.id}`} className="text-primary hover:underline">
                            Open the customer
                        </Link>
                    </>
                }
                actions={
                    <IssueClaimDialog
                        customerId={d.customer.id}
                        customerName={d.customer.name}
                        orgName={d.orgName}
                        signInUrl={signInUrl}
                        locale={d.locale}
                        timeZone={d.timeZone}
                    />
                }
            />
            <div className="grid max-w-4xl gap-6">
                <section className="grid gap-2">
                    <h2 className="text-lg font-semibold">Phones that can sign in</h2>
                    <div className="overflow-x-auto rounded-xl border bg-card">
                        <Table>
                            <TableHeader>
                                <TableRow className="hover:bg-transparent">
                                    <TableHead>Phone</TableHead>
                                    <TableHead>How linked</TableHead>
                                    <TableHead>Linked</TableHead>
                                    <TableHead>Last sign-in</TableHead>
                                    <TableHead>Status</TableHead>
                                    <TableHead className="w-0"/>
                                </TableRow>
                            </TableHeader>
                            <TableBody>
                                {d.identities.length === 0 ? (
                                    <TableRow className="hover:bg-transparent">
                                        <TableCell colSpan={6} className="h-20 text-center text-muted-foreground">
                                            No phone has signed in for this customer yet.
                                        </TableCell>
                                    </TableRow>
                                ) : (
                                    d.identities.map((i) => (
                                        <TableRow key={i.linkId}>
                                            <TableCell className="font-mono text-xs">{mask(i.phone)}</TableCell>
                                            <TableCell>{LINK_VIA_LABELS[i.via as keyof typeof LINK_VIA_LABELS] ?? i.via}</TableCell>
                                            <TableCell
                                                className="whitespace-nowrap text-muted-foreground">{when(i.linkedAt)}</TableCell>
                                            <TableCell
                                                className="whitespace-nowrap text-muted-foreground">{i.lastSignInAt ? when(i.lastSignInAt) : "Never"}</TableCell>
                                            <TableCell className="space-x-1">
                                                {i.unlinkedAt ?
                                                    <Badge variant="outline">Unlinked {when(i.unlinkedAt)}</Badge> :
                                                    <Badge
                                                        variant={IDENTITY_STATUS_TONES[i.status]}>{IDENTITY_STATUS_LABELS[i.status]}</Badge>}
                                            </TableCell>
                                            <TableCell className="whitespace-nowrap text-right">
                                                {!i.unlinkedAt && (
                                                    <span className="flex justify-end gap-2">
                            <UnlinkIdentityDialog identityId={i.identityId} customerId={d.customer.id}
                                                  phone={mask(i.phone)}/>
                            <IdentityStatusDialog identityId={i.identityId} phone={mask(i.phone)}
                                                  disable={i.status === "active"}/>
                          </span>
                                                )}
                                            </TableCell>
                                        </TableRow>
                                    ))
                                )}
                            </TableBody>
                        </Table>
                    </div>
                    <p className="text-xs text-muted-foreground">Disabling a phone affects every customer it speaks for
                        (a phone can speak for several). Unlinking affects this customer only.</p>
                </section>

                <section className="grid gap-2">
                    <h2 className="text-lg font-semibold">Claim codes</h2>
                    <div className="overflow-x-auto rounded-xl border bg-card">
                        <Table>
                            <TableHeader>
                                <TableRow className="hover:bg-transparent">
                                    <TableHead>Issued</TableHead>
                                    <TableHead>Why</TableHead>
                                    <TableHead>Expires</TableHead>
                                    <TableHead>Status</TableHead>
                                    <TableHead className="w-0"/>
                                </TableRow>
                            </TableHeader>
                            <TableBody>
                                {d.claims.length === 0 ? (
                                    <TableRow className="hover:bg-transparent">
                                        <TableCell colSpan={5} className="h-20 text-center text-muted-foreground">
                                            No claim code has been issued for this customer.
                                        </TableCell>
                                    </TableRow>
                                ) : (
                                    d.claims.map((c) => (
                                        <TableRow key={c.id}>
                                            <TableCell className="whitespace-nowrap">{when(c.createdAt)}</TableCell>
                                            <TableCell>{CLAIM_REASON_LABELS[c.reason as keyof typeof CLAIM_REASON_LABELS] ?? c.reason}</TableCell>
                                            <TableCell
                                                className="whitespace-nowrap text-muted-foreground">{when(c.expiresAt)}</TableCell>
                                            <TableCell>
                                                <Badge
                                                    variant={CLAIM_STATUS_TONES[c.status]}>{CLAIM_STATUS_LABELS[c.status]}</Badge>
                                            </TableCell>
                                            <TableCell className="text-right">{c.status === "active" &&
                                                <RevokeClaimButton claimId={c.id}/>}</TableCell>
                                        </TableRow>
                                    ))
                                )}
                            </TableBody>
                        </Table>
                    </div>
                    <p className="text-xs text-muted-foreground">Codes are never shown again after they are issued.</p>
                </section>
            </div>
        </>
    );
}
