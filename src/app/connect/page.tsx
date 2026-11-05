import { notFound } from "next/navigation";
import { teamMode } from "@/lib/team/config";
import { ConnectMachine } from "@/components/connect-machine";
import "../settings/team/team.css";
export const dynamic = "force-dynamic";
export default async function Page({
  searchParams,
}: {
  searchParams: Promise<{ code?: string }>;
}) {
  if (!teamMode()) notFound();
  return (
    <main className="team-auth">
      <ConnectMachine code={(await searchParams).code ?? ""} />
    </main>
  );
}
