import { Redirect } from "expo-router";
import { useSession } from "../state/app";

/**
 * The first URL ("/") belongs to the tabs, which `Stack.Protected` removes while signed out, so a cold
 * start without a session lands here. Send the phone to whichever side its session allows.
 */
export default function NotFound() {
  const { signedIn } = useSession();
  return <Redirect href={signedIn ? "/" : "/sign-in"} />;
}
