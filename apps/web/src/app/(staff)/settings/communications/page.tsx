import { PolicySettingsPage } from "../policy-view";

export const metadata = { title: "Communications settings" };

// N-01, N-03, N-05, N-06: delivery, triggers, wallet thresholds and the reading-reminder fee, one new version per save.
export default function CommunicationsSettingsPage() {
  return <PolicySettingsPage area="communications" />;
}
