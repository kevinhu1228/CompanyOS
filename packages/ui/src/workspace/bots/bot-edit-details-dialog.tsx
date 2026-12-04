'use client';

import type { Bot, BotUpdateInput } from '@kortix/sdk';
import { useUpdateBot } from '@kortix/sdk/react';
import { useId, useState } from 'react';

import { useTranslations } from '../../i18n';
import { Button } from '../../primitives/button';
import { Field, FieldDescription, FieldGroup, FieldLabel } from '../../primitives/field';
import { Input } from '../../primitives/input';
import Loading from '../../primitives/loading';
import { Modal, ModalBody, ModalContent, ModalFooter, ModalHeader, ModalTitle } from '../../primitives/modal';
import { Textarea } from '../../primitives/textarea';

/** `BOT_LIMITS` in `@kortix/api-contract` bots.ts. */
const NAME_MAX = 80;
const DESCRIPTION_MAX = 500;

/** The fields of the dialog that differ from the saved Bot, as a PATCH body. Pure. */
export function detailsChanges(bot: Pick<Bot, 'name' | 'description'>, draft: { name: string; description: string }): BotUpdateInput {
  return {
    ...(draft.name.trim() !== bot.name ? { name: draft.name.trim() } : {}),
    ...(draft.description.trim() !== bot.description ? { description: draft.description.trim() } : {}),
  };
}

/**
 * "Edit details": the Bot's name and description. Opened from the panel's
 * identity and from the chat header's name, only for a person with
 * `access.configure`. Every error stays in the dialog; Save closes it.
 */
export function BotEditDetailsDialog({
  projectId,
  bot,
  open,
  onOpenChange,
}: {
  projectId: string;
  bot: Bot;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const update = useUpdateBot(projectId);
  const pending = update.isPending;
  const close = () => {
    if (!pending) onOpenChange(false);
  };
  return (
    <Modal open={open} onOpenChange={(next) => (next ? onOpenChange(true) : close())}>
      <ModalContent className="sm:max-w-md" showCloseButton={!pending}>
        {/* Mounted per open, so each open starts from the saved Bot. */}
        {open ? <DetailsForm bot={bot} update={update} onDone={() => onOpenChange(false)} onCancel={close} /> : null}
      </ModalContent>
    </Modal>
  );
}

function DetailsForm({
  bot,
  update,
  onDone,
  onCancel,
}: {
  bot: Bot;
  update: ReturnType<typeof useUpdateBot>;
  onDone: () => void;
  onCancel: () => void;
}) {
  const t = useTranslations('botPage.details');
  const id = useId();
  const pending = update.isPending;
  const [name, setName] = useState(bot.name);
  const [description, setDescription] = useState(bot.description);
  const [error, setError] = useState<'empty' | 'failed' | null>(null);

  const submit = () => {
    if (pending) return;
    if (!name.trim()) return setError('empty');
    const changes = detailsChanges(bot, { name, description });
    if (Object.keys(changes).length === 0) return onDone();
    update.mutate({ botId: bot.bot_id, input: changes }, { onSuccess: onDone, onError: () => setError('failed') });
  };

  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      <ModalHeader>
        <ModalTitle>{t('title')}</ModalTitle>
      </ModalHeader>
      <ModalBody>
        <FieldGroup className="gap-5">
          <Field className="gap-1.5">
            <FieldLabel htmlFor={`${id}-name`}>{t('nameLabel')}</FieldLabel>
            <Input
              id={`${id}-name`}
              autoComplete="off"
              autoFocus
              value={name}
              maxLength={NAME_MAX}
              aria-invalid={error === 'empty' ? true : undefined}
              aria-describedby={error ? `${id}-error` : undefined}
              disabled={pending}
              onChange={(event) => {
                setName(event.target.value);
                if (error) setError(null);
              }}
            />
          </Field>
          <Field className="gap-1.5">
            <FieldLabel htmlFor={`${id}-description`}>{t('descriptionLabel')}</FieldLabel>
            <Textarea
              id={`${id}-description`}
              value={description}
              maxLength={DESCRIPTION_MAX}
              minHeight={72}
              maxHeight={200}
              placeholder={t('descriptionPlaceholder')}
              disabled={pending}
              onChange={(event) => {
                setDescription(event.target.value);
                if (error === 'failed') setError(null);
              }}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
                  event.preventDefault();
                  submit();
                }
              }}
            />
          </Field>
          {error ? (
            <FieldDescription id={`${id}-error`} className="text-destructive" aria-live="polite">
              {error === 'empty' ? t('nameRequired') : t('failed')}
            </FieldDescription>
          ) : null}
        </FieldGroup>
      </ModalBody>
      <ModalFooter>
        <Button type="button" variant="outline-ghost" onClick={onCancel} disabled={pending}>
          {t('cancel')}
        </Button>
        <Button type="submit" disabled={pending} aria-busy={pending || undefined}>
          {pending ? <Loading className="size-4 shrink-0" /> : null}
          {t('save')}
        </Button>
      </ModalFooter>
    </form>
  );
}
