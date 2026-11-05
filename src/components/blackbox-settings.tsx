import Link from "next/link";
import { AssessorSettings } from "./assessor-settings";
import { teamMode } from "@/lib/team/config";
export function BlackboxSettings({
  historyConfiguration,
}: {
  historyConfiguration?: string;
}) {
  return teamMode() ? (
    <Link href="/settings/team" className="efficiency-button">
      Settings
    </Link>
  ) : (
    <AssessorSettings historyConfiguration={historyConfiguration} />
  );
}
