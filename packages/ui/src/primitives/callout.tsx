import * as React from 'react';

import { cn } from '../lib/utils';
import { AlertDescription as CalloutDescription, AlertTitle as CalloutTitle } from './alert';

// An Alert without the fill or the glyph: the tone is a 4px left rule. For inline notes that sit in
// a flow (a transcript, a form) where a filled box would read heavier than its message.
const CALLOUT_RULE = {
  default: 'border-kortix-blue',
  success: 'border-kortix-green',
  warning: 'border-kortix-orange',
  destructive: 'border-kortix-red',
} as const;

function Callout({
  className,
  variant = 'default',
  ...props
}: React.ComponentProps<'div'> & { variant?: keyof typeof CALLOUT_RULE }) {
  return (
    <div
      role="alert"
      data-slot="callout"
      className={cn(
        'flex w-full min-w-0 flex-col border-l-4 py-0.5 pl-3 text-sm',
        CALLOUT_RULE[variant],
        className,
      )}
      {...props}
    />
  );
}

export { Callout, CalloutDescription, CalloutTitle };
