import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
  useInTooltipGroup,
} from './tooltip';

export type HintProps = {
  label?: React.ReactNode;
  children?: React.ReactNode;
  side?: 'top' | 'right' | 'bottom' | 'left';
  align?: 'start' | 'center' | 'end';
  sideOffset?: number;
  alignOffset?: number;
  className?: string;
  content?: React.ReactNode;
  /** False: the hint stays on `side` even when it does not fit there (a rail, where a flip would cover the next item). */
  avoidCollisions?: boolean;
} & React.ComponentProps<typeof Tooltip>;

const Hint = ({
  label,
  children,
  className,
  side = 'right',
  align = 'center',
  sideOffset = 10,
  alignOffset = 10,
  content,
  avoidCollisions,
  ...props
}: HintProps) => {
  const tooltip = (
    <Tooltip {...props}>
      <TooltipTrigger asChild>{children}</TooltipTrigger>
      <TooltipContent
        side={side}
        align={align}
        sideOffset={sideOffset}
        alignOffset={alignOffset}
        avoidCollisions={avoidCollisions}
        className={className}
      >
        {label ? label : content}
      </TooltipContent>
    </Tooltip>
  );
  // Join the nearest provider's delay group, so that once one hint is open the
  // next one opens with no delay. A provider of its own would make every hint a
  // group of one and wait the full delay each time. Outside any provider (SSR
  // tests, a host without the app shell) the hint brings its own.
  return useInTooltipGroup() ? tooltip : <TooltipProvider>{tooltip}</TooltipProvider>;
};

export { Hint };
export default Hint;
