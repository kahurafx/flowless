import { Suspense } from "react";
import { PageTitle, TextLink } from "@/components/portal/ui";
import { portalTitle } from "@/data/portal/meta";
import { getLang } from "@/data/portal/session";
import { portalPath } from "@/lib/portal/paths";
import { t } from "@/lib/portal/i18n";
import { SignInFlow } from "../sign-in-flow";

export const generateMetadata = () => portalTitle("signin.title");

export default function SignInPage({ params }: PageProps<"/portal/[orgCode]/sign-in">) {
  return (
    <Suspense>
      <Body params={params} />
    </Suspense>
  );
}

async function Body({ params }: { params: PageProps<"/portal/[orgCode]/sign-in">["params"] }) {
  const { orgCode } = await params;
  const lang = await getLang();
  return (
    <>
      <PageTitle lead={t(lang, "signin.lead")}>{t(lang, "signin.title")}</PageTitle>
      <SignInFlow orgCode={orgCode} lang={lang} mode="phone" />
      <p className="mt-6 border-t pt-4">
        <TextLink href={portalPath(orgCode, "/claim")}>{t(lang, "signin.noPhone")}</TextLink>
      </p>
    </>
  );
}
