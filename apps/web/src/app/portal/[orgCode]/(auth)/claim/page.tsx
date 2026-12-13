import {Suspense} from "react";
import {PageTitle, TextLink} from "@/components/portal/ui";
import {portalTitle} from "@/data/portal/meta";
import {getLang} from "@/data/portal/session";
import {portalPath} from "@/lib/portal/paths";
import {t} from "@/lib/portal/i18n";
import {SignInFlow} from "../sign-in-flow";

export const generateMetadata = () => portalTitle("claim.title");

export default function ClaimPage({params}: PageProps<"/portal/[orgCode]/claim">) {
    return (
        <Suspense>
            <Body params={params}/>
        </Suspense>
    );
}

async function Body({params}: { params: PageProps<"/portal/[orgCode]/claim">["params"] }) {
    const {orgCode} = await params;
    const lang = await getLang();

    return (
        <>
            <PageTitle lead={t(lang, "claim.lead")}>{t(lang, "claim.title")}</PageTitle>
            <SignInFlow orgCode={orgCode} lang={lang} mode="claim"/>
            <p className="mt-6 border-t pt-4">
                <TextLink href={portalPath(orgCode, "/sign-in")}>{t(lang, "claim.back")}</TextLink>
            </p>
        </>
    );
}
