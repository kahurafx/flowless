import type { Metadata } from "next";
import { LandingPage } from "@/components/landing/landing-page";
import { LANDING_COPY, LANDING_PATH } from "@/lib/landing-content";

export const metadata: Metadata = {
  title: LANDING_COPY.en.title,
  description: LANDING_COPY.en.description,
  alternates: { canonical: LANDING_PATH.en, languages: { en: LANDING_PATH.en, sw: LANDING_PATH.sw } },
};

export default function WelcomePage() {
  return <LandingPage lang="en" />;
}
