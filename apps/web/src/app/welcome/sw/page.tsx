import type { Metadata } from "next";
import { LandingPage } from "@/components/landing/landing-page";
import { LANDING_COPY, LANDING_PATH } from "@/lib/landing-content";

export const metadata: Metadata = {
  title: LANDING_COPY.sw.title,
  description: LANDING_COPY.sw.description,
  alternates: { canonical: LANDING_PATH.sw, languages: { en: LANDING_PATH.en, sw: LANDING_PATH.sw } },
};

export default function WelcomeSwahiliPage() {
  return <LandingPage lang="sw" />;
}
