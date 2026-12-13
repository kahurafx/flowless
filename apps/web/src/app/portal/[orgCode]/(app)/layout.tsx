import {Suspense} from "react";
import {PortalNav} from "@/components/portal/nav";
import {getLang, load} from "@/data/portal/session";

/** Everything a signed-in customer sees. `me` is the guard: a missing or ended session redirects to sign-in. */
export default function AppLayout({children, params}: LayoutProps<"/portal/[orgCode]">) {
    return (
        <div
            className="mx-auto flex w-full max-w-6xl flex-1 flex-col lg:flex-row lg:items-start lg:gap-6 lg:px-4 print:block print:max-w-none">
            <Suspense fallback={<div className="lg:w-56 lg:shrink-0"/>}>
                <Nav params={params}/>
            </Suspense>
            <main id="main" tabIndex={-1}
                  className="w-full min-w-0 flex-1 px-4 py-6 outline-none lg:px-0 print:p-0 [&>form]:max-w-xl">
                {children}
            </main>
        </div>
    );
}

async function Nav({params}: { params: LayoutProps<"/portal/[orgCode]">["params"] }) {
    const {orgCode} = await params;
    const lang = await getLang();
    const me = await load(orgCode, (api) => api.portal.me());
    return <PortalNav orgCode={orgCode} lang={lang} phone={me.ok ? me.data.identity.phone : ""}/>;
}
