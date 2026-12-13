export type ViewerControl = "forward" | "back" | "left" | "right" | "sprint" | "jump" | "sneak";
type States = Partial<Record<ViewerControl, boolean>>;
export type SendMovement = (changes: States) => void;

export function createViewerControls(send: SendMovement) {
  const keyboard = new Set<ViewerControl>();
  const touch = new Set<ViewerControl>();
  const active = new Set<ViewerControl>();
  let jumpTimer: ReturnType<typeof setTimeout> | undefined;

  function update(source: Set<ViewerControl>, states: States) {
    let changes: States | undefined;
    for (const key of Object.keys(states) as ViewerControl[]) {
      if (states[key]) source.add(key);
      else source.delete(key);
      const pressed = keyboard.has(key) || touch.has(key);
      if (pressed === active.has(key)) continue;
      if (pressed) active.add(key);
      else active.delete(key);
      changes ??= {};
      changes[key] = pressed;
    }
    if (changes) send(changes);
  }

  return {
    keys(states: States) {
      update(keyboard, states);
    },
    keyboard(key: ViewerControl, pressed: boolean) {
      update(keyboard, { [key]: pressed });
    },
    touch(states: States) {
      update(touch, states);
    },
    tapJump() {
      clearTimeout(jumpTimer);
      update(touch, { jump: true });
      jumpTimer = setTimeout(() => {
        jumpTimer = undefined;
        update(touch, { jump: false });
      }, 200);
    },
    jump(pressed: boolean) {
      update(touch, { jump: pressed });
    },
    vector({ x, y }: { x: number; y: number }) {
      const dead = 0.28;
      update(touch, {
        forward: y < -dead, back: y > dead, left: x < -dead, right: x > dead, sprint: Math.hypot(x, y) > 0.85,
      });
    },
    release() {
      clearTimeout(jumpTimer);
      jumpTimer = undefined;
      if (!active.size) return;
      const changes: States = {};
      for (const key of active) changes[key] = false;
      keyboard.clear();
      touch.clear();
      active.clear();
      send(changes);
    },
  };
}
