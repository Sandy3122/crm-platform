// "Move up" and "Move down" for one row of a list whose order matters (M16-07, A3a). There is no dragging: a keyboard, a
// screen reader and a phone all use the same two buttons. The list keeps its own order and its own save; this draws the
// buttons, says when a move is not possible, and keeps keyboard focus on the row's buttons after the row has moved
// (a moved row is a new place in the page, and the browser drops focus from an element that is moved).
// Built from the project Button and Lucide icons: no new package.
import { ChevronDown, ChevronUp } from 'lucide-react';
import { useLayoutEffect, useRef } from 'react';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { t } from '@/records/t';

export interface OrderButtonsProps {
  /** what the row is, for the name of each button: "Move {name} up" (the person hears which row) */
  name: string;
  /** the row's place in the whole list, from 0 */
  index: number;
  count: number;
  /** a move is being saved: more presses wait */
  pending?: boolean;
  /** -1 up, 1 down. The list does the move and the save; it is not called when the move is not possible. */
  onMove: (by: -1 | 1) => void;
}

export function OrderButtons({ name, index, count, pending = false, onMove }: OrderButtonsProps) {
  const up = useRef<HTMLButtonElement>(null);
  const down = useRef<HTMLButtonElement>(null);
  const pressed = useRef<{ by: -1 | 1; from: number } | null>(null);
  const first = index === 0;
  const last = index === count - 1;
  // After the row has moved (its place in the list changed) and the save is over: the button that was pressed gets focus
  // again, or the other one when the row reached an end (a disabled button cannot hold focus). A refused move leaves the
  // place as it was, so nothing moves focus then.
  useLayoutEffect(() => {
    const p = pressed.current;
    if (pending || p === null) return;
    pressed.current = null;
    if (index === p.from) return;
    (p.by === -1 ? (first ? down : up) : last ? up : down).current?.focus();
  }, [pending, index, first, last]);
  const press = (by: -1 | 1) => {
    if (pending) return;
    pressed.current = { by, from: index };
    onMove(by);
  };
  return (
    <div className="flex items-center gap-1" data-order-buttons>
      <Button
        ref={up}
        variant="outline"
        size="icon"
        isDisabled={first}
        aria-label={t('order.up', 'Move {name} up', { name })}
        onPress={() => press(-1)}
      >
        <Icon icon={ChevronUp} name="ChevronUp" className="size-4" />
      </Button>
      <Button
        ref={down}
        variant="outline"
        size="icon"
        isDisabled={last}
        aria-label={t('order.down', 'Move {name} down', { name })}
        onPress={() => press(1)}
      >
        <Icon icon={ChevronDown} name="ChevronDown" className="size-4" />
      </Button>
    </div>
  );
}
