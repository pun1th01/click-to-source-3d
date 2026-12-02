/**
 * Every line of code that uses an object, and its values as they change each frame.
 *
 * Where an object was made is one line. A bug is usually in another: the loop that
 * moves it, the handler that changes its colour, the function it was passed to. The
 * dev server reads the code and follows the object from where it was made, through
 * the names that hold it, the functions it is returned from and passed to, and the
 * files they are in, and lists every line that touches it.
 */

/** One line that uses the object. */
export type ObjectUsage = {
  file: string;
  /** The function the line is in: `animate`, `Rock.update`, `(top level)`. */
  function: string;
  line: number;
  column: number;
  /** The line itself, trimmed. */
  code: string;
  /** What the line does with it: `made here`, `changes rotation.y`, `passed to animate()`. */
  what: string;
  /** The name it is known by on that line: `rock`, `this.rock`, `meshRef.current`. */
  via: string;
  /** When the line runs, when that can be told: `every frame`, `on click`, `on a timer`. */
  when: string | null;
};

/** The object to look for: where it was made, and the calls that led there. */
export type UsagesRequest = {
  file: string;
  line: number;
  column?: number;
  /** The record's call frames, outermost first: what follows a returned object to its caller. */
  frames?: Array<{ name: string; calledAt?: { file: string; line: number; column?: number } }>;
};

export type UsagesAnswer =
  | {
      status: "ready";
      usages: ObjectUsage[];
      /** Every name it was found under. */
      holders: string[];
      /** Stopped at the limit of how much is followed. */
      truncated: boolean;
    }
  | { status: "not_found"; reason: string };

/** The dev-server endpoint that finds every line using an object. */
export const USAGES_PATH = "/__cts/usages";

/** One value of an object, watched over the last few seconds. */
export type LiveValue = {
  /** As it would be written in code: `rotation.y`, `material.opacity`, `uniforms.uTime`. */
  name: string;
  last: number;
  min: number;
  max: number;
  /** Whether it changed at all while watched. */
  changing: boolean;
  /** Evenly spaced samples, oldest first, for a graph. */
  samples: number[];
};

/** What sampling an object's values over some frames found. */
export type LiveSample = {
  status: "ready";
  /** The object, as a person would name it. */
  object: string;
  frames: number;
  seconds: number;
  /** Values that changed, then a count of those that didn't. */
  changing: LiveValue[];
  steady: number;
  /** Why no frames came, when the developer froze the scene. */
  note?: string;
};
