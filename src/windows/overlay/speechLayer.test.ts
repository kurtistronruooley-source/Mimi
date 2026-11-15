// @vitest-environment jsdom
import { afterEach, expect, it } from "vitest";
import { visibleSpeechButtons } from "./speechLayer";

afterEach(() => { document.body.replaceChildren(); });
function rect(element: Element, x: number, y: number, width = 28, height = 28) {
  element.getBoundingClientRect = () => ({ x, y, width, height, left: x, top: y, right: x + width, bottom: y + height, toJSON() {} });
}
it("reports both sources in their actual measured positions, independent of lane layout", () => {
  const root = document.createElement("div"); document.body.append(root);
  root.innerHTML = '<span data-speech-reference="system:1"></span><span data-speech-reference="microphone:2"></span>';
  rect(root.children[0], 5, 40); rect(root.children[1], 350, 40);
  expect(visibleSpeechButtons(root, 640, 480)).toEqual([
    { reference: "system:1", x: 5, y: 40, width: 28, height: 28 },
    { reference: "microphone:2", x: 350, y: 40, width: 28, height: 28 },
  ]);
  rect(root.children[1], 5, 240);
  expect(visibleSpeechButtons(root, 640, 480)[1].y).toBe(240);
});
it("excludes offscreen, ancestor-clipped and hidden buttons; clearing leaves no targets", () => {
  const root = document.createElement("div"); document.body.append(root);
  root.style.overflowY = "hidden"; rect(root, 0, 0, 640, 100);
  root.innerHTML = '<span data-speech-reference="system:1"></span>';
  rect(root.firstElementChild!, 0, 85);
  expect(visibleSpeechButtons(root, 640, 480)).toEqual([]);
  rect(root.firstElementChild!, -1, 5);
  expect(visibleSpeechButtons(root, 640, 480)).toEqual([]);
  rect(root.firstElementChild!, 1, 5); root.style.visibility = "hidden";
  expect(visibleSpeechButtons(root, 640, 480)).toEqual([]);
  root.replaceChildren(); expect(visibleSpeechButtons(root, 640, 480)).toEqual([]);
});
it("bounds the number of native targets", () => {
  const root = document.createElement("div"); document.body.append(root);
  for (let n = 0; n < 80; n++) {
    const button = document.createElement("span"); button.dataset.speechReference = `system:${n}`;
    rect(button, 0, 0); root.append(button);
  }
  expect(visibleSpeechButtons(root, 640, 480)).toHaveLength(64);
});
