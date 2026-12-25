import type { LucideProps } from 'lucide-react';
import type { ComponentType } from 'react';

const RTL_FLIP_ICONS = new Set([
  'ArrowLeft',
  'ArrowRight',
  'ChevronLeft',
  'ChevronRight',
  'ChevronsLeft',
  'ChevronsRight',
  'ArrowLeftRight',
  'Undo',
  'Redo',
  'CornerDownLeft',
  'CornerDownRight',
  'CornerUpLeft',
  'CornerUpRight',
  'ExternalLink',
  'LogIn',
  'LogOut',
  'MoveLeft',
  'MoveRight',
  'Megaphone',
  'SkipBack',
  'SkipForward',
]);

interface IconProps extends LucideProps {
  icon: ComponentType<LucideProps>;
  name: string;
}

export function Icon({ icon: LucideIcon, name, className, ...props }: IconProps) {
  const flip = RTL_FLIP_ICONS.has(name);
  return (
    <LucideIcon
      aria-hidden
      className={`${flip ? 'rtl:-scale-x-100' : ''} ${className ?? ''}`.trim()}
      {...props}
    />
  );
}
