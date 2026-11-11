import { PolicySettingsPage } from "../policy-view";

export const metadata = { title: "Payments settings" };

// P-01, P-07, P-08, P-10: receipts, polling, statement format and reconciliation rules, one new version per save.
export default function PaymentsSettingsPage() {
  return <PolicySettingsPage area="payments" />;
}
