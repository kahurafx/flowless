import { PolicySettingsPage } from "../policy-view";

export const metadata = { title: "Customer portal settings" };

// U-01, M-11, P-01: reading disputes, complaints, paying from the portal (when Payments is licensed) and sign-in limits.
export default function PortalSettingsPage() {
  return <PolicySettingsPage area="portal" />;
}
