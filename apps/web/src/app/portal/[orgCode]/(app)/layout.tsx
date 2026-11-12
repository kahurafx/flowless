import { Suspense } from "react";
import { PortalNav } from "@/components/portal/nav";
import { getLang, load } from "@/data/portal/session";

/** Everything a signed-in customer sees. `me` is the guard: a missing or ended session redirects to sign-in. */
export default function AppLayout({ children, params }: LayoutProps<"/portal/[orgCode]">) {
  return (
    <>
      <Suspense fallback={null}>
        <Nav params={params} />
      </Suspense>
      <main id="main" tabIndex={-1} className="mx-auto w-full max-w-3xl flex-1 px-4 py-6 outline-none print:max-w-none print:p-0">
        {children}
      </main>
    </>
  );
}

async function Nav({ params }: { params: LayoutProps<"/portal/[orgCode]">["params"] }) {
  const { orgCode } = await params;
  const lang = await getLang();
  const me = await load(orgCode, (api) => api.portal.me());
  return <PortalNav orgCode={orgCode} lang={lang} phone={me.ok ? me.data.identity.phone : ""} />;
}
