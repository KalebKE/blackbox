"use client";
import { useEffect, useState } from "react";
export function ConnectMachine({ code }: { code: string }) {
  const [name, setName] = useState(""),
    [error, setError] = useState(""),
    [approved, setApproved] = useState(false),
    [busy, setBusy] = useState(false);
  useEffect(() => {
    fetch("/api/v1/team/pair?id=" + encodeURIComponent(code))
      .then(async (r) => {
        const v = await r.json();
        if (!r.ok) throw new Error(v.error);
        setName(v.name);
      })
      .catch((e) => setError(e.message));
  }, [code]);
  async function approve() {
    setBusy(true);
    try {
      const r = await fetch("/api/v1/team/pair/approve", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ id: code }),
        }),
        v = await r.json();
      if (!r.ok) throw new Error(v.error);
      setApproved(true);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Approval failed");
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <h1>{approved ? "Machine connected" : "Connect a machine"}</h1>
      {approved ? (
        <p>Return to your terminal to finish setup.</p>
      ) : (
        <>
          <p>{name || "Loading machine…"}</p>
          <p>
            <code>{code}</code>
          </p>
          <button disabled={!name || busy} onClick={approve}>
            Approve {name}
          </button>
        </>
      )}
      {error && <p role="alert">{error}</p>}
    </>
  );
}
