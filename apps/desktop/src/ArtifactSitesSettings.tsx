import { useEffect, useId, useState } from "react";
import type {
  OpenArtifactSite,
  OpenArtifactSitesRequest,
  OpenArtifactSitesResult,
} from "@nocturne/core/protocol";
import type { RpcClient } from "@nocturne/rpc/client";
import { MoreMenu } from "./MoreMenu";
import { Badge, Button, PageHeader, SettingsGroup, SettingsRow } from "./ui";

export function ArtifactSitesSettings({
  client,
  active,
  clearSiteCookies,
}: {
  client: Pick<RpcClient["runtime"], "openArtifactSites"> | undefined;
  active: boolean;
  clearSiteCookies?: ((origin: string) => Promise<void>) | undefined;
}) {
  const addressId = useId();
  const [address, setAddress] = useState("");
  const [sites, setSites] = useState<OpenArtifactSite[]>([]);
  const [pending, setPending] = useState<{ name: string; userCode: string | undefined }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const message = (failure: unknown) => {
    if (
      typeof failure === "object" &&
      failure !== null &&
      "message" in failure &&
      typeof failure.message === "string"
    ) {
      return failure.message;
    }
    return String(failure);
  };

  useEffect(() => {
    if (!client || !active || pending || busy) return;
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
    if (!client || !pending || busy) return;
    let live = true;
    const wait = async () => {
      try {
        let result: OpenArtifactSitesResult;
        do {
          result = await client.openArtifactSites({ action: "wait", name: pending.name });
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

  const update = async (input: OpenArtifactSitesRequest, disconnectedOrigin?: string) => {
    if (!client) return;
    setError(undefined);
    setBusy(true);
    try {
      const result = await client.openArtifactSites(input);
      setSites(result.sites);
      setPending(
        result.pending === undefined
          ? undefined
          : { name: result.pending, userCode: result.userCode },
      );
      if (input.action === "connect") {
        setError(result.warning);
        if (!result.pending && result.warning === undefined) setAddress("");
      }
      if (input.action === "disconnect" && disconnectedOrigin !== undefined) {
        await clearSiteCookies?.(disconnectedOrigin);
      }
    } catch (failure) {
      setError(message(failure));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="page3" aria-label="Open Artifact">
      <div className="spage">
        <div className="readable">
          <PageHeader title="Open Artifact" />
          <div className="sbody">
            <SettingsGroup>
              <form
                onSubmit={(event) => {
                  event.preventDefault();
                  if (!busy && !pending && address.trim())
                    void update({ action: "connect", address });
                }}
              >
                <SettingsRow label="地址" labelFor={addressId} error={error}>
                  <input
                    id={addressId}
                    className="input"
                    value={address}
                    disabled={!client || busy || !!pending}
                    onChange={(event) => {
                      setAddress(event.currentTarget.value);
                    }}
                  />
                </SettingsRow>
                {pending?.userCode !== undefined && (
                  <SettingsRow label="代码">
                    <code>{pending.userCode}</code>
                  </SettingsRow>
                )}
                <div className="srow srow-submit">
                  <div className="ctl">
                    {pending ? (
                      <Button
                        size="sm"
                        disabled={!client || busy}
                        onClick={() => void update({ action: "cancel", name: pending.name })}
                      >
                        取消
                      </Button>
                    ) : (
                      <Button size="sm" type="submit" disabled={!client || busy || !address.trim()}>
                        {busy && sites.length === 0 ? "连接中" : "连接"}
                      </Button>
                    )}
                  </div>
                </div>
              </form>
            </SettingsGroup>
            {sites.length > 0 && (
              <SettingsGroup>
                {sites.map((site) => (
                  <SettingsRow
                    key={site.name}
                    label={site.origin}
                    badge={sites.length > 1 && site.isDefault ? <Badge>默认</Badge> : undefined}
                  >
                    <MoreMenu
                      items={[
                        sites.length > 1 && {
                          label: "默认",
                          disabled: !client || busy || !!pending || site.isDefault,
                          onSelect: () => void update({ action: "default", name: site.name }),
                        },
                        {
                          label: "断开",
                          disabled: !client || busy || !!pending,
                          onSelect: () =>
                            void update({ action: "disconnect", name: site.name }, site.origin),
                        },
                      ]}
                    />
                  </SettingsRow>
                ))}
              </SettingsGroup>
            )}
          </div>
        </div>
      </div>
    </section>
  );
}
