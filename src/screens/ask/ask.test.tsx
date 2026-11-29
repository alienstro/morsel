import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { Link, MemoryRouter, Route, Routes, useNavigate } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { invoke, resetTauri, responses } from "../../test/tauri";
import { AskScreen } from "./AskScreen";

vi.mock("@tauri-apps/api/core", async () => ({ invoke: (await import("../../test/tauri")).invoke }));
vi.mock("@tauri-apps/api/event", async () => ({ listen: (await import("../../test/tauri")).listen }));

const answer = {
  id: 5,
  question: "What did Acme say about the price?",
  answer: "Acme thinks the price is fair for the first year.\n\n- They want a discount above 50 seats.",
  sources: [
    { meetingId: 3, title: "Acme discovery call", startedAt: new Date(2026, 10, 2, 11, 0).getTime() },
    { meetingId: 6, title: "Acme intro call", startedAt: new Date(2026, 9, 29, 14, 0).getTime() },
  ],
};

function askCalls() {
  return invoke.mock.calls.filter(([c]) => c === "ask").map(([, a]) => a);
}

beforeEach(() => {
  resetTauri();
  responses.list_asks = [{ ...answer, id: 2, question: "What did we decide on pricing?", answer: "Ten percent off.", sources: [] }];
  responses.ask = answer;
  responses.get_ask = { ...answer, id: 2, question: "What did we decide on pricing?", answer: "Ten percent off.", sources: [] };
});

function Back() {
  const navigate = useNavigate();
  return <button type="button" onClick={() => navigate(-1)}>Back</button>;
}

function renderAt(path: string) {
  render(
    <MemoryRouter initialEntries={[path]}>
      <Link to="/ask">Ask Morsel</Link>
      <Back />
      <Routes>
        <Route path="/ask" element={<AskScreen />} />
        <Route path="/ask/:id" element={<AskScreen />} />
        <Route path="/note/:id" element={<p>note page</p>} />
      </Routes>
    </MemoryRouter>,
  );
}

describe("AskScreen", () => {
  it("input_is_empty_as_soon_as_the_question_is_sent", async () => {
    let resolve: (a: typeof answer) => void = () => {};
    responses.ask = () => new Promise((r) => { resolve = r; });
    renderAt("/ask");
    const box = screen.getByLabelText("Ask about your meetings") as HTMLInputElement;
    fireEvent.change(box, { target: { value: "price?" } });
    fireEvent.submit(box.closest("form")!);
    expect(box.value).toBe("");
    expect(await screen.findByRole("status")).toBeInTheDocument();
    expect(screen.getByText("price?", { selector: ".question-bubble" })).toBeInTheDocument();
    resolve(answer);
    expect(await screen.findByText("Acme thinks the price is fair for the first year.")).toBeInTheDocument();
    expect(box.value).toBe("");
  });

  it("failed_question_retries_without_typing_again", async () => {
    responses.ask = () => Promise.reject({ code: "network", message: "network or provider error: timeout" });
    renderAt("/ask");
    const box = screen.getByLabelText("Ask about your meetings") as HTMLInputElement;
    fireEvent.change(box, { target: { value: "price?" } });
    fireEvent.submit(box.closest("form")!);
    expect(await screen.findByRole("alert")).toBeInTheDocument();
    expect(box.value).toBe("");
    responses.ask = answer;
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Acme thinks the price is fair for the first year.")).toBeInTheDocument();
    expect(askCalls().map((a) => (a as { question: string }).question)).toEqual(["price?", "price?"]);
  });

  it("typing_while_loading_keeps_new_text_after_the_answer", async () => {
    let resolve: (a: typeof answer) => void = () => {};
    responses.ask = () => new Promise((r) => { resolve = r; });
    renderAt("/ask");
    const box = screen.getByLabelText("Ask about your meetings") as HTMLInputElement;
    fireEvent.change(box, { target: { value: "price?" } });
    fireEvent.submit(box.closest("form")!);
    await screen.findByRole("status");
    fireEvent.change(box, { target: { value: "next one" } });
    resolve(answer);
    expect(await screen.findByText("Acme thinks the price is fair for the first year.")).toBeInTheDocument();
    expect(box.value).toBe("next one");
  });

  it("double_enter_sends_one_question", async () => {
    responses.ask = () => new Promise(() => {});
    renderAt("/ask");
    const box = screen.getByLabelText("Ask about your meetings") as HTMLInputElement;
    fireEvent.change(box, { target: { value: "price?" } });
    fireEvent.submit(box.closest("form")!);
    fireEvent.submit(box.closest("form")!);
    expect(askCalls()).toHaveLength(1);
  });

  it("spaces_only_question_sends_nothing_and_keeps_the_spaces", () => {
    renderAt("/ask");
    const box = screen.getByLabelText("Ask about your meetings") as HTMLInputElement;
    fireEvent.change(box, { target: { value: "   " } });
    fireEvent.submit(box.closest("form")!);
    expect(askCalls()).toHaveLength(0);
    expect(box.value).toBe("   ");
  });

  it("query_param_asks_once_and_input_is_empty", async () => {
    renderAt("/ask?q=price%3F");
    expect(await screen.findByText("Acme thinks the price is fair for the first year.")).toBeInTheDocument();
    expect(askCalls()).toHaveLength(1);
    expect((screen.getByLabelText("Ask about your meetings") as HTMLInputElement).value).toBe("");
  });

  it("new_question_empties_the_typed_text", async () => {
    renderAt("/ask/2");
    await screen.findByText("Ten percent off.");
    const box = screen.getByLabelText("Ask about your meetings") as HTMLInputElement;
    fireEvent.change(box, { target: { value: "draft" } });
    fireEvent.click(screen.getByRole("button", { name: "New question" }));
    expect(box.value).toBe("");
    expect(box).toHaveFocus();
  });

  it("ask_sends_question_and_range", async () => {
    renderAt("/ask");
    const ask = screen.getByRole("button", { name: "Ask" });
    expect(ask).toBeDisabled();
    fireEvent.change(screen.getByLabelText("Ask about your meetings"), { target: { value: "What did Acme say about the price?" } });
    fireEvent.change(screen.getByLabelText("Time range"), { target: { value: "week" } });
    fireEvent.click(ask);
    await waitFor(() => expect(askCalls()).toEqual([{ question: "What did Acme say about the price?", range: "week", meetingId: null }]));
  });

  it("answer_shows_source_links", async () => {
    renderAt("/ask");
    fireEvent.change(screen.getByLabelText("Ask about your meetings"), { target: { value: "price?" } });
    fireEvent.click(screen.getByRole("button", { name: "Ask" }));
    expect(await screen.findByText("Acme thinks the price is fair for the first year.")).toBeInTheDocument();
    expect(screen.getByText("They want a discount above 50 seats.")).toBeInTheDocument();
    expect(screen.getByText("From 2 meetings")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("link", { name: "Acme discovery call, 2 Nov" }));
    expect(await screen.findByText("note page")).toBeInTheDocument();
  });

  it("query_param_asks_at_once", async () => {
    renderAt("/ask?q=pricing");
    await waitFor(() => expect(askCalls()).toEqual([{ question: "pricing", range: "all", meetingId: null }]));
    expect(await screen.findByText("Acme thinks the price is fair for the first year.")).toBeInTheDocument();
  });

  it("earlier_question_opens_saved_answer", async () => {
    renderAt("/ask");
    fireEvent.click(await screen.findByRole("link", { name: "What did we decide on pricing?" }));
    expect(await screen.findByText("Ten percent off.")).toBeInTheDocument();
    expect(invoke).toHaveBeenCalledWith("get_ask", { id: 2 });
    expect(askCalls()).toHaveLength(0);
  });

  it("error_shows_message", async () => {
    responses.ask = () => Promise.reject({ code: "invalid", message: "invalid value: download the notes model in Settings first" });
    renderAt("/ask");
    fireEvent.change(screen.getByLabelText("Ask about your meetings"), { target: { value: "anything" } });
    fireEvent.click(screen.getByRole("button", { name: "Ask" }));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Download the notes model in Settings first.");
    expect(alert).not.toHaveTextContent("invalid value");
    expect(screen.getByRole("link", { name: "Open Settings" })).toHaveAttribute("href", "/settings/models");
    expect(screen.getByText("anything", { selector: ".question-bubble" })).toBeInTheDocument();
  });

  it("failed_question_replaces_previous_answer_and_tries_again", async () => {
    renderAt("/ask");
    fireEvent.change(screen.getByLabelText("Ask about your meetings"), { target: { value: "price?" } });
    fireEvent.click(screen.getByRole("button", { name: "Ask" }));
    expect(await screen.findByText("Acme thinks the price is fair for the first year.")).toBeInTheDocument();

    responses.ask = () => Promise.reject({ code: "network", message: "network or provider error: timeout" });
    fireEvent.change(screen.getByLabelText("Ask about your meetings"), { target: { value: "Who owns the rollout?" } });
    fireEvent.change(screen.getByLabelText("Time range"), { target: { value: "month" } });
    fireEvent.click(screen.getByRole("button", { name: "Ask" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Network or provider error: timeout.");
    expect(screen.getByText("Who owns the rollout?", { selector: ".question-bubble" })).toBeInTheDocument();
    expect(screen.queryByText("Acme thinks the price is fair for the first year.")).not.toBeInTheDocument();

    responses.ask = { ...answer, id: 7, question: "Who owns the rollout?", answer: "Priya owns the rollout." };
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Priya owns the rollout.")).toBeInTheDocument();
    expect(askCalls()[askCalls().length - 1]).toEqual({ question: "Who owns the rollout?", range: "month", meetingId: null });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Try again" })).not.toBeInTheDocument();
  });

  it("earlier_question_after_failure_shows_its_answer", async () => {
    renderAt("/ask");
    fireEvent.change(screen.getByLabelText("Ask about your meetings"), { target: { value: "price?" } });
    fireEvent.click(screen.getByRole("button", { name: "Ask" }));
    expect(await screen.findByText("Acme thinks the price is fair for the first year.")).toBeInTheDocument();

    responses.ask = () => Promise.reject({ code: "network", message: "network or provider error: timeout" });
    fireEvent.change(screen.getByLabelText("Ask about your meetings"), { target: { value: "Who owns the rollout?" } });
    fireEvent.click(screen.getByRole("button", { name: "Ask" }));
    expect(await screen.findByRole("alert")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("link", { name: "What did Acme say about the price?" }));
    expect(await screen.findByText("Acme thinks the price is fair for the first year.")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("new_question_after_failure_clears_error", async () => {
    responses.ask = () => Promise.reject({ code: "network", message: "network or provider error: timeout" });
    renderAt("/ask");
    fireEvent.change(screen.getByLabelText("Ask about your meetings"), { target: { value: "first?" } });
    fireEvent.click(screen.getByRole("button", { name: "Ask" }));
    expect(await screen.findByRole("alert")).toBeInTheDocument();

    responses.ask = answer;
    fireEvent.change(screen.getByLabelText("Ask about your meetings"), { target: { value: "price?" } });
    fireEvent.click(screen.getByRole("button", { name: "Ask" }));
    expect(await screen.findByText("Acme thinks the price is fair for the first year.")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.queryByText("first?")).not.toBeInTheDocument();
  });

  it("sidebar_link_opens_empty_page", async () => {
    renderAt("/ask/2");
    expect(await screen.findByText("Ten percent off.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("link", { name: "Ask Morsel" }));
    expect(await screen.findByText(/Ask a question about your meetings/)).toBeInTheDocument();
    expect(screen.queryByText("Ten percent off.")).not.toBeInTheDocument();
  });

  it("new_question_clears_page_and_focuses_input", async () => {
    renderAt("/ask/2");
    expect(await screen.findByText("Ten percent off.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "New question" }));
    expect(await screen.findByText(/Ask a question about your meetings/)).toBeInTheDocument();
    expect(screen.queryByText("Ten percent off.")).not.toBeInTheDocument();
    expect(screen.getByLabelText("Ask about your meetings")).toHaveFocus();
  });

  it("new_question_while_loading_keeps_answer_in_history_only", async () => {
    let resolve: (a: typeof answer) => void = () => {};
    responses.ask = () => new Promise((r) => { resolve = r; });
    renderAt("/ask");
    fireEvent.change(screen.getByLabelText("Ask about your meetings"), { target: { value: "price?" } });
    fireEvent.click(screen.getByRole("button", { name: "Ask" }));
    expect(await screen.findByRole("status")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "New question" }));
    resolve(answer);
    expect(await screen.findByRole("link", { name: answer.question })).toBeInTheDocument();
    expect(screen.queryByText("Acme thinks the price is fair for the first year.")).not.toBeInTheDocument();
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    expect(screen.getByText(/Ask a question about your meetings/)).toBeInTheDocument();
  });

  it("back_after_new_question_shows_earlier_answer", async () => {
    renderAt("/ask/2");
    expect(await screen.findByText("Ten percent off.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "New question" }));
    expect(await screen.findByText(/Ask a question about your meetings/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(await screen.findByText("Ten percent off.")).toBeInTheDocument();
  });
  it("sidebar_link_after_load_error_clears_error", async () => {
    responses.get_ask = () => Promise.reject({ code: "not_found", message: "no such question" });
    renderAt("/ask/9");
    expect(await screen.findByRole("alert")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("link", { name: "Ask Morsel" }));
    await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
  });

  it("earlier_question_while_loading_keeps_earlier_page", async () => {
    let resolve: (a: typeof answer) => void = () => {};
    responses.ask = () => new Promise((r) => { resolve = r; });
    renderAt("/ask");
    fireEvent.change(screen.getByLabelText("Ask about your meetings"), { target: { value: "price?" } });
    fireEvent.click(screen.getByRole("button", { name: "Ask" }));
    expect(await screen.findByRole("status")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("link", { name: "What did we decide on pricing?" }));
    expect(await screen.findByText("Ten percent off.")).toBeInTheDocument();
    resolve(answer);
    expect(await screen.findByRole("link", { name: answer.question })).toBeInTheDocument();
    expect(screen.getByText("Ten percent off.")).toBeInTheDocument();
    expect(screen.queryByText("Acme thinks the price is fair for the first year.")).not.toBeInTheDocument();
  });
});
