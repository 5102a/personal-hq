import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import App from "./App";

describe("Personal HQ M1-01 desktop skeleton", () => {
  it("renders three-column shell with honest offline unavailable states", async () => {
    render(<App />);

    expect(screen.getByTestId("hq-shell")).toBeInTheDocument();
    expect(screen.getByTestId("offline-banner")).toBeInTheDocument();
    expect(screen.getByTestId("sf-status")).toHaveTextContent("unavailable");
    expect(screen.getByTestId("pa-status")).toHaveTextContent("unavailable");
    expect(screen.getByTestId("transport-mode")).toHaveTextContent("unknown");
    expect(await screen.findByTestId("host-status")).toHaveTextContent("unavailable");
  });

  it("switches active navigation section cleanly without external calls", async () => {
    render(<App />);

    const traceBtn = screen.getByRole("button", { name: /执行追踪/ });
    fireEvent.click(traceBtn);

    expect(traceBtn).toHaveAttribute("aria-current", "page");
    expect(screen.getByRole("heading", { name: /执行追踪（骨架占位）/ })).toBeInTheDocument();
    expect(await screen.findByTestId("host-status")).toHaveTextContent("unavailable");
  });
});
