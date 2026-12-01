import { useEffect, useId, useState } from "react";
import type {
  OpenArtifactSite,
  OpenArtifactSitesRequest,
  OpenArtifactSitesResult,
} from "@nocturne/core/protocol";
import type { RpcClient } from "@nocturne/rpc/client";
import { Button, SettingsGroup, SettingsRow } from "./ui";

export function ArtifactSitesSettings({
  client,
  active,
}: {
  client: Pick<RpcClient["runtime"], "openArtifactSites">;
  active: boolean;
}) {
  const addressId = useId();
  const [address, setAddress] = useState("");
  const [sites, setSites] = useState<OpenArtifactSite[]>([]);
  const [pending, setPending] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const message = (failure: unknown) =>
    failure instanceof Error ? failure.message : String(failure);

  useEffect(() => {
    if (!active || pending || busy) return;
    let live = true;
    void client.openArtifactSites({ action: "list" }).then(
      (result) => {
        if (live) setSites(result.sites);
      },
      (failure: unknown) => {
        if (live) setError(message(failure));
      },
    );
    return () => {
      live = false;
    };
  }, [client, active, busy, pending]);

  useEffect(() => {
    if (!pending || busy) return;
    let live = true;
    const wait = async () => {
      try {
        let result: OpenArtifactSitesResult;
        do {
          result = await client.openArtifactSites({ action: "wait", name: pending });
        } while (live && result.pending);
        if (live) {
          setSites(result.sites);
          setPending(undefined);
          setAddress("");
        }
      } catch (failure) {
        if (live) {
          setError(message(failure));
          setPending(undefined);
        }
      }
    };
    void wait();
    return () => {
      live = false;
    };
  }, [client, pending, busy]);

  const update = async (input: OpenArtifactSitesRequest) => {
    setError(undefined);
    setBusy(true);
    try {
      const result = await client.openArtifactSites(input);
      setSites(result.sites);
      setPending(result.pending);
      if (input.action === "connect" && !result.pending) setAddress("");
    } catch (failure) {
      setError(message(failure));
    } finally {
      setBusy(false);
    }
  };

  return (
    <SettingsGroup title="Open Artifact">
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (!busy && !pending && address.trim()) void update({ action: "connect", address });
        }}
      >
        <SettingsRow label="地址" labelFor={addressId} error={error}>
          <input
            id={addressId}
            className="input"
            value={address}
            disabled={busy || !!pending}
            onChange={(event) => {
              setAddress(event.currentTarget.value);
            }}
          />
          {pending ? (
            <Button
              size="sm"
              disabled={busy}
              onClick={() => void update({ action: "cancel", name: pending })}
            >
              取消
            </Button>
          ) : (
            <Button size="sm" type="submit" disabled={busy || !address.trim()}>
              {busy && sites.length === 0 ? "连接中" : "连接"}
            </Button>
          )}
        </SettingsRow>
      </form>
      {sites.map((site) => (
        <SettingsRow key={site.name} label={site.origin}>
          {sites.length > 1 && (
            <Button
              size="sm"
              disabled={busy || !!pending || site.isDefault}
              onClick={() => void update({ action: "default", name: site.name })}
            >
              默认
            </Button>
          )}
          <Button
            size="sm"
            disabled={busy || !!pending}
            onClick={() => void update({ action: "disconnect", name: site.name })}
          >
            断开
          </Button>
        </SettingsRow>
      ))}
    </SettingsGroup>
  );
}
