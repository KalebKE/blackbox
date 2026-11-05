import Link from "next/link";
import { notFound } from "next/navigation";
import { teamMode } from "@/lib/team/config";
import { TeamSettings } from "@/components/team-settings";
import "../../efficiency.css";
import "./team.css";
export const dynamic = "force-dynamic";
export default function Page() {
  if (!teamMode()) notFound();
  return (
    <main className="efficiency-page">
      <header className="efficiency-title">
        <h1>Settings</h1>
        <Link href="/">Back to Efficiency</Link>
      </header>
      <TeamSettings />
    </main>
  );
}
