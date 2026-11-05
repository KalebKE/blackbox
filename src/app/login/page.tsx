import Link from "next/link";
import { notFound } from "next/navigation";
import { teamMode } from "@/lib/team/config";
import { safeReturn } from "@/lib/team/auth";
import "../settings/team/team.css";
export const dynamic = "force-dynamic";
export default async function Page({
  searchParams,
}: {
  searchParams: Promise<{ return?: string }>;
}) {
  if (!teamMode()) notFound();
  const p = await searchParams;
  return (
    <main className="team-auth">
      <h1>Your team’s Blackbox</h1>
      <p>Sign in with your invited GitHub account.</p>
      <Link
        href={
          "/api/v1/team/auth/login?return=" +
          encodeURIComponent(safeReturn(p.return ?? null))
        }
      >
        Continue with GitHub
      </Link>
    </main>
  );
}
