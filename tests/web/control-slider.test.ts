import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { createElement } from "react";

import { ControlSlider } from "../../web-next/components/control-slider";

afterEach(cleanup);

function fixture(submit: (value: number) => Promise<boolean>) {
  const slider = (confirmed: number, busy = false) => createElement(ControlSlider, {
    label: "Brightness", limits: { min: 10, max: 100 }, confirmed, disabled: false, busy, submit, className: "",
  });
  const view = render(slider(46));
  const input = view.getByRole<HTMLInputElement>("slider", { name: "Brightness" });
  return { view, slider, input };
}

test("a successful submission can be reversed before the next status reading", async () => {
  const sent: number[] = [];
  const { input } = fixture(async value => {
    sent.push(value);
    return sent.length !== 3;
  });
  for (const [value, expected] of [[60, "60"], [46, "46"], [50, "46"]]) {
    fireEvent.change(input, { target: { value: String(value) } });
    await act(async () => { fireEvent.keyUp(input, { key: "ArrowRight" }); });
    assert.equal(input.value, expected);
  }
  assert.deepEqual(sent, [60, 46, 50]);
});

test("status updates preserve the focused slider and any unsubmitted edit", async () => {
  const sent: number[] = [];
  const { view, slider, input } = fixture(async value => {
    sent.push(value);
    return true;
  });
  input.focus();
  fireEvent.change(input, { target: { value: "65" } });
  view.rerender(slider(50, true));
  assert.equal(view.getByRole("slider"), input);
  assert.equal(input.disabled, false);
  assert.equal(input.getAttribute("aria-disabled"), "true");
  assert.equal(document.activeElement, input);
  fireEvent.change(input, { target: { value: "72" } });
  await act(async () => { fireEvent.keyUp(input, { key: "ArrowRight" }); });
  assert.equal(input.value, "65");
  assert.deepEqual(sent, []);

  view.rerender(slider(50));
  assert.equal(input.hasAttribute("aria-disabled"), false);
  fireEvent.pointerCancel(input);
  assert.equal(input.value, "50");
  assert.equal(document.activeElement, input);
});

test("pilot head buttons respect limits and use the accepted position before polling", async () => {
  const sent: number[] = [];
  const view = render(createElement(ControlSlider, {
    label: "Head", limits: { min: 100, max: 300 }, confirmed: 295, disabled: false, busy: false,
    className: "", stepLabels: ["Lower", "Raise"], submit: async value => { sent.push(value); return true; },
  }));
  const raise = view.getByRole<HTMLButtonElement>("button", { name: "Raise" });
  await act(async () => { fireEvent.click(raise); });
  assert.equal(raise.disabled, true);
  await act(async () => { fireEvent.click(view.getByRole("button", { name: "Lower" })); });
  assert.deepEqual(sent, [300, 290]);
});
