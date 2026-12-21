import type { NavSectionId } from "../store/workbenchStore";
import BotDirectorySection from "./BotDirectoryView";
import ChangeBriefingSection from "./ChangeBriefingView";
import DecisionInboxSection from "./DecisionInboxView";
import DeliveryAcceptanceSection from "./DeliveryAcceptanceView";
import HealthCheckSection from "./HealthCheckView";
import OverviewSection from "./OverviewView";
import PaReconciliationSection from "./PaReconciliationView";
import ProjectsSection from "./ProjectsView";
import SessionDetailSection from "./SessionDetailView";
import TraceListSection from "./TraceListView";
import "./views.css";

/** Maps the active navigation section to its read-only view. */
export default function ViewRouter({ section }: { readonly section: NavSectionId }) {
  switch (section) {
    case "overview":
      return <OverviewSection />;
    case "projects":
      return <ProjectsSection />;
    case "sessions":
      return <SessionDetailSection />;
    case "traces":
      return <TraceListSection />;
    case "bots":
      return <BotDirectorySection />;
    case "pa":
      return <PaReconciliationSection />;
    case "acceptance":
      return <DeliveryAcceptanceSection />;
    case "inbox":
      return <DecisionInboxSection />;
    case "briefing":
      return <ChangeBriefingSection />;
    case "doctor":
      return <HealthCheckSection />;
  }
}
