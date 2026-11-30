import type { SessionTaskDto } from "@mise/shared";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { SessionEndDialog } from "./SessionEndDialog";

/**
 * The screen-level flow lives in `Focus.test.tsx`; what is here is the dialog's
 * own keyboard and re-entry behaviour, which the screen cannot reach — its
 * overlay is what stops another session mutation from being started while the
 * dialog is open.
 */

function sessionTask(overrides: Partial<SessionTaskDto>): SessionTaskDto {
  return {
    taskId: "t1",
    title: "Write spec",
    project: null,
    estimateMin: null,
    priority: 2,
    outcome: null,
    note: null,
    lastNote: null,
    ...overrides,
  };
}

const TASKS = [sessionTask({})];

type Props = Parameters<typeof SessionEndDialog>[0];

/** Renders the dialog open, with a focusable element outside it to escape to. */
function renderDialog(overrides: Partial<Props> = {}): {
  onCancel: ReturnType<typeof vi.fn>;
  onSubmit: ReturnType<typeof vi.fn>;
} {
  const onCancel = vi.fn();
  const onSubmit = vi.fn(() => true);
  render(
    <>
      <button type="button">Behind the dialog</button>
      <SessionEndDialog
        open
        tasks={overrides.tasks ?? TASKS}
        evenSplit={overrides.evenSplit ?? false}
        submitting={overrides.submitting ?? false}
        error={overrides.error ?? null}
        onCancel={overrides.onCancel ?? onCancel}
        onSubmit={overrides.onSubmit ?? onSubmit}
      />
    </>,
  );

  return { onCancel, onSubmit };
}

const dialog = () => screen.getByRole("dialog");
const outside = () => screen.getByRole("button", { name: "Behind the dialog" });
const cancelButton = () => screen.getByRole("button", { name: "Cancel" });

const submitButton = () =>
  screen.getByRole("button", {
    name: /save and end session|ending session/i,
  });

const choose = (title: string, outcome: string) => {
  fireEvent.click(
    within(screen.getByRole("group", { name: title })).getByRole("radio", {
      name: outcome,
    }),
  );
};

/** `false` once the handler has called `preventDefault` on the key. */
const press = (key: string, init: KeyboardEventInit = {}) =>
  fireEvent.keyDown(document, { key, ...init });

describe("SessionEndDialog re-entry guard", () => {
  it("sends one payload for an impatient double tap", () => {
    const { onSubmit } = renderDialog();
    choose("Write spec", "Done");

    const button = submitButton();
    fireEvent.click(button);
    fireEvent.click(button);

    // The parent took the first one; `submitting` only reaches this component
    // on the next render, so the guard is what stops the second.
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });

  it("lets the next submit through when the parent could not take the first", () => {
    // What the parent answers when another session mutation is unanswered: no
    // request was sent, so no `submitting` ever arrives to release a guard.
    const onSubmit = vi.fn<Props["onSubmit"]>().mockReturnValueOnce(false);
    renderDialog({ onSubmit });
    choose("Write spec", "Done");

    fireEvent.click(submitButton());
    fireEvent.click(submitButton());

    expect(onSubmit).toHaveBeenCalledTimes(2);
  });
});

describe("SessionEndDialog keyboard", () => {
  it("closes on Escape", () => {
    const { onCancel } = renderDialog();

    expect(press("Escape")).toBe(true);
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it("ignores Escape while the end request is unanswered", () => {
    const { onCancel } = renderDialog({ submitting: true });

    // Cancel is dead while the request is in flight; Escape is the same button
    // by another name, and closing here would hide the failure to come.
    expect(cancelButton()).toBeDisabled();
    press("Escape");

    expect(onCancel).not.toHaveBeenCalled();
  });

  /**
   * jsdom does not move focus for a Tab keydown, so what these assert is the
   * handler's own work — the `preventDefault` and the `focus()` it makes. The
   * browser's default movement, which the handler deliberately leaves alone in
   * the middle of the dialog, is not observable here.
   */
  it("wraps Tab from the last control back to the first", () => {
    renderDialog();
    choose("Write spec", "Done");
    cancelButton().focus();

    expect(press("Tab")).toBe(false);
    expect(document.activeElement).toBe(
      within(dialog()).getByRole("radio", { name: "Done" }),
    );
  });

  it("wraps Shift+Tab from the container back to the last control", () => {
    renderDialog();

    // Where opening the dialog left focus: the container counts as the top.
    expect(document.activeElement).toBe(dialog());
    expect(press("Tab", { shiftKey: true })).toBe(false);
    expect(document.activeElement).toBe(cancelButton());
  });

  it("pulls Tab back in from outside the dialog", () => {
    renderDialog();
    choose("Write spec", "Done");
    outside().focus();

    expect(press("Tab")).toBe(false);
    expect(dialog().contains(document.activeElement)).toBe(true);
  });

  it("holds Tab inside the dialog while every control is disabled", () => {
    renderDialog({ submitting: true });
    // Nothing in the dialog can take focus mid-request, so the trap has
    // nothing to wrap between — Tab must still not walk out behind it.
    outside().focus();

    expect(press("Tab")).toBe(false);
    expect(document.activeElement).toBe(dialog());
    expect(press("Tab", { shiftKey: true })).toBe(false);
    expect(document.activeElement).toBe(dialog());
  });
});
