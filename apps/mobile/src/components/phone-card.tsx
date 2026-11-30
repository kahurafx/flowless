import { useFocusEffect } from "expo-router";
import { useCallback, useState } from "react";
import { api } from "../lib/api";
import { phoneError, shownPhone } from "../lib/phone";
import { useSync, useToast } from "../state/app";
import { Button, Card, Field, Text } from "./ui";

/**
 * The signed-in person's own number, where SMS notices go (K-07). Online only, and kept nowhere on
 * the phone: it is personal data and nothing in the field depends on it.
 */
export function PhoneCard() {
  const { online } = useSync();
  const showToast = useToast();
  /** `undefined` until the server has said. */
  const [saved, setSaved] = useState<string | null | undefined>(undefined);
  /** What has been typed over it; `null` when untouched. */
  const [typed, setTyped] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);

  useFocusEffect(
    useCallback(() => {
      if (!online) return;
      let live = true;
      api.access.myPhone.query().then(
        (r) => {
          if (!live) return;
          setSaved(r.phone);
          setError("");
        },
        (err: unknown) => live && setError(phoneError(err)),
      );
      return () => {
        live = false;
      };
    }, [online]),
  );

  const loaded = saved !== undefined;
  const value = typed ?? shownPhone(saved ?? null);
  const changed = loaded && value.trim() !== shownPhone(saved);

  const save = async () => {
    setSaving(true);
    setError("");
    try {
      const res = await api.access.setMyPhone.mutate({ phone: value.trim() || null });
      setSaved(res.phone);
      setTyped(null);
      showToast(res.phone ? "Number saved" : "Number removed", "success");
    } catch (err) {
      setError(phoneError(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Card style={{ gap: 12, padding: 16 }}>
      {online || loaded ? (
        <>
          <Field
            label="Your phone number"
            hint="SMS notices, such as a job given to you, go here. Leave it empty to remove it."
            error={error || undefined}
            value={value}
            onChangeText={setTyped}
            editable={loaded && online && !saving}
            placeholder={loaded ? "0712 345 678" : error ? "" : "Loading…"}
            keyboardType="phone-pad"
            autoComplete="tel"
            maxLength={30}
            mono
          />
          {online ? (
            <Button label="Save number" variant="secondary" compact loading={saving} disabled={!changed} onPress={save} />
          ) : (
            <Text v="small" tone="muted">
              Connect to change your number.
            </Text>
          )}
        </>
      ) : (
        <Text v="small" tone="muted">
          Connect to see or change the phone number your SMS notices go to.
        </Text>
      )}
    </Card>
  );
}
