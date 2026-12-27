import { Command } from 'cmdk';
import { cn } from '../../lib/utils';
import type { Command as CommandType } from '../../features/commands/command';
import type { ReactElement } from 'react';
import { useLocale } from '../../i18n';

interface CommandItemProps {
  command: CommandType;
  onSelect: () => void;
  /** Optional prefix for the cmdk item `value` to disambiguate the same command
   *  appearing in multiple groups (e.g. Recent + source group). The command's
   *  `id` is preserved for history lookup/selection. */
  valuePrefix?: string;
}

export function CommandItem({ command, onSelect, valuePrefix }: CommandItemProps): ReactElement {
  const locale = useLocale();
  const Icon = command.icon;
  const { label } = command;
  const value = valuePrefix ? `${valuePrefix}${command.id}` : command.id;

  // Re-register the option on a language switch: cmdk caches keywords by item value.
  return (
    <Command.Item
      key={locale}
      value={value}
      onSelect={onSelect}
      keywords={command.keywords ? [label, ...command.keywords] : [label]}
      className={cn(
        'flex items-center gap-3 rounded-xl px-3 py-2 text-sm text-text transition-colors',
        'data-[selected=true]:bg-accent/10 data-[selected=true]:text-text',
        'dark:data-[selected=true]:bg-accent/15',
      )}
    >
      <Icon className="h-4 w-4 shrink-0 text-muted" aria-hidden="true" />
      <span className="flex-1 truncate">{label}</span>
      {command.shortcut && (
        <div className="flex items-center gap-1">
          {command.shortcut.map((key) => (
            <kbd
              key={key}
              className="rounded border border-border/60 bg-surface px-1.5 py-0.5 text-[10px] font-mono text-muted dark:bg-surface-dark-2"
            >
              {key}
            </kbd>
          ))}
        </div>
      )}
    </Command.Item>
  );
}
