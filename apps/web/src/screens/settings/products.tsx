// Products (M9-12). API: GET/POST /v1/products, PATCH /v1/products/{id}; needs `deals.view`
// to read and `deals.manage` to change (the client has no permissions source, so a refusal is drawn in words: a 403
// on the list shows the not-permitted state and no way to add).
// - The catalogue is a lookup list a Deal can name: a name, an optional SKU, a price and its currency. No pricing
//   rules, tax or stock (owner decision 6, TASKS-M9.md).
// - Money is typed in the currency's main unit and sent as whole minor units by string work (lib/format.ts), never
//   by multiplying a float. There is no tenant currency to start from yet, so the field starts empty.
// - The SKU is fixed once saved (the API leaves it out of an update); the edit form says so.
// - Deactivate and Reactivate are a status, not a deletion, so they run at once without a dialog (the ChoiceList
//   precedent): Deals that already name a product keep it, and Reactivate undoes it. Active products come first.
// - Delete (PADR-107) opens the shared Delete dialog: open and lost Deals that name it move to another active product
//   first; a won Deal keeps the old name.
// - Writes go through useWrite: one Idempotency-Key per submit, `If-Match` from the row's version on a PATCH.
import { useQuery } from '@tanstack/react-query';
import { Package, Pencil, Plus, RefreshCw, Trash2 } from 'lucide-react';
import { type ReactNode, type Ref, type RefObject, useMemo, useRef, useState } from 'react';
import { api, unwrap } from '@/api/client';
import type { ApiError } from '@/api/errors';
import type { components } from '@/api/schema.gen';
import { type ColumnDef, DataTable } from '@/components/patterns/data-table';
import { FormField } from '@/components/patterns/form-pattern';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { Input } from '@/components/ui/input';
import { toast } from '@/components/ui/toast';
import { formatMoney, type MoneyInput, moneyInputValue, parseMoneyInput } from '@/lib/format';
import { entityLabel } from '@/nav/labels';
import { isCurrencyCode, normaliseCurrency } from '@/records/currency';
import { DeleteDialog } from '@/records/delete-dialog';
import { EmptyPlace } from '@/records/display';
import { FormSheet, SheetForm } from '@/records/form-sheet';
import { RecordList } from '@/records/record-states';
import { lower, t } from '@/records/t';
import { useWrite } from '@/records/write';
import { etagOfVersion } from './choice-rules';
import { SettingsPage } from './frame';
import { settingDeletion } from './setting-delete';

type Product = components['schemas']['Product'];
type Written = components['schemas']['Product'];

const RESOURCE = 'products';
/** the server's limits (src/modules/deal/products.ts) */
const NAME_MAX = 200;
const SKU_MAX = 64;
const QUIET = 'text-[length:var(--text-sm)] text-[var(--color-muted)]';

interface ProductBody {
  name?: string;
  sku?: string;
  price_minor?: number;
  currency?: string;
  active?: boolean;
}

/** Active products first, then deactivated ones; the API's order (by name) holds inside each group. */
export function activeFirst(rows: readonly Product[]): Product[] {
  return [...rows.filter((r) => r.active), ...rows.filter((r) => !r.active)];
}

/** Words for this screen's field codes (the shared words say "person" for `duplicate`). */
export function productFieldWords(field: string, code: string): string | null {
  if (field === 'sku' && code === 'duplicate') {
    return t('settings.products.error.skuDuplicate', 'Another product already uses this SKU.');
  }
  if (code !== 'invalid') return null;
  if (field === 'name') {
    return t('settings.products.error.name', 'Enter a name of up to {max} characters.', {
      max: String(NAME_MAX),
    });
  }
  if (field === 'sku') {
    return t('settings.products.error.sku', 'Use up to {max} characters, or leave the SKU empty.', {
      max: String(SKU_MAX),
    });
  }
  if (field === 'price_minor') {
    return t('settings.products.error.price', 'Enter a price of zero or more.');
  }
  if (field === 'currency') {
    return t('settings.products.error.currency', 'Enter the three-letter currency code, for example AED.');
  }
  return null;
}

const place = (field: string): string | null =>
  field === 'name' || field === 'sku' || field === 'currency'
    ? field
    : field === 'price_minor'
      ? 'price'
      : null;

const priceProblem = (reason: Exclude<MoneyInput, { ok: true }>['reason']): string =>
  reason === 'empty'
    ? t('settings.products.price.required', 'Enter a price.')
    : reason === 'negative'
      ? t('settings.products.price.negative', 'The price cannot be negative.')
      : reason === 'decimals'
        ? t('settings.products.price.decimals', 'Use no more decimals than the currency has.')
        : reason === 'too_big'
          ? t('settings.products.price.tooBig', 'This price is too large.')
          : t('settings.products.price.format', 'Enter the price as a number, for example 2500.50.');

const update = (row: Product, body: ProductBody, h: { idempotencyKey: string; ifMatch?: string }) =>
  api().PATCH('/v1/products/{id}', {
    params: {
      path: { id: row.id },
      header: { 'If-Match': h.ifMatch ?? '', 'Idempotency-Key': h.idempotencyKey },
    },
    body,
  });

export function Component() {
  const query = useQuery({
    queryKey: [RESOURCE],
    retry: false,
    queryFn: async () => unwrap(await api().GET('/v1/products')),
  });
  const rows = useMemo(() => activeFirst(query.data?.data ?? []), [query.data]);
  const [creating, setCreating] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  // the live row, so a Reload after a 412 puts the new version into the form
  const editing = rows.find((r) => r.id === editingId);
  // the header button stays once the list has a row, so it is where focus goes after the first product is added
  // (and after a delete, whose button went with its row)
  const headerAddRef = useRef<HTMLButtonElement>(null);

  const columns = useMemo<ColumnDef<Product>[]>(
    () => [
      {
        id: 'name',
        accessorFn: (r) => r.name,
        header: t('settings.products.col.name', 'Name'),
        // the table cell is nowrap + truncate; a long name wraps here so it cannot push Edit and Deactivate off-screen
        cell: ({ row }) => (
          <span className="block min-w-48 max-w-[40ch] whitespace-normal wrap-anywhere font-medium text-[var(--color-ink)]">
            {row.original.name}
          </span>
        ),
      },
      {
        id: 'sku',
        accessorFn: (r) => r.sku ?? '',
        header: t('settings.products.col.sku', 'SKU'),
        cell: ({ row }) => <Sku value={row.original.sku} />,
      },
      {
        id: 'price',
        accessorFn: (r) => r.price_minor,
        header: t('settings.products.col.price', 'Price'),
        cell: ({ row }) => <Price row={row.original} />,
      },
      {
        id: 'status',
        accessorFn: (r) => (r.active ? 'active' : 'inactive'),
        header: t('settings.products.col.status', 'Status'),
        cell: ({ row }) => <Status active={row.original.active} />,
      },
      {
        id: 'actions',
        header: () => <span className="sr-only">{t('settings.products.col.actions', 'Actions')}</span>,
        enableSorting: false,
        cell: ({ row }) => (
          <div className="flex items-start justify-end gap-1">
            <EditButton row={row.original} onPress={() => setEditingId(row.original.id)} />
            <ToggleButton row={row.original} />
            <DeleteButton row={row.original} rows={rows} focusAfter={headerAddRef} />
          </div>
        ),
      },
    ],
    [rows],
  );

  const deal1 = lower(entityLabel('deal', 'one'));
  const deals = lower(entityLabel('deal', 'many'));
  const add = t('settings.products.add', 'Add product');
  const addButton = (ref?: Ref<HTMLButtonElement>) => (
    <Button ref={ref} onPress={() => setCreating(true)}>
      <Icon icon={Plus} name="Plus" className="size-4" />
      {add}
    </Button>
  );
  return (
    <SettingsPage
      title={t('settings.products.title', 'Products')}
      description={t(
        'settings.products.description',
        'The products and services a {deal} can name, with a price for each.',
        { deal: deal1 },
      )}
      {...(query.status === 'success' ? { count: rows.length } : {})}
      // no way to add when the list itself was refused or could not be read
      actions={query.status === 'error' ? undefined : addButton(headerAddRef)}
    >
      <RecordList
        query={query}
        isEmpty={rows.length === 0}
        padded={false}
        empty={
          <EmptyPlace
            icon={Package}
            iconName="Package"
            title={t('settings.products.empty.title', 'No products yet')}
            description={t(
              'settings.products.empty.description',
              'Add the products and services you offer, with a price for each.',
            )}
            action={addButton()}
          />
        }
      >
        {/* from `md` up a table; below it a list of cards, so Edit and Deactivate are never off-screen to the right */}
        <div className="hidden md:block">
          <DataTable
            aria-label={t('settings.products.title', 'Products')}
            columns={columns}
            data={rows}
            getRowId={(r) => r.id}
            pagination={{
              pageIndex: 0,
              pageSize: Math.max(rows.length, 1),
              total: rows.length,
              onPageChange: () => {},
            }}
            showPagination={false}
            maxBodyHeight="65svh"
            density="compact"
          />
        </div>
        <ul aria-label={t('settings.products.title', 'Products')} className="flex flex-col gap-3 md:hidden">
          {rows.map((row) => (
            <li
              key={row.id}
              className="flex flex-col gap-2 rounded-[var(--radius-panel)] border border-[var(--color-line)] bg-[var(--color-surface)] p-4"
            >
              <div className="flex items-start justify-between gap-3">
                <span className="min-w-0 break-words font-medium text-[var(--color-ink)]">{row.name}</span>
                <Status active={row.active} />
              </div>
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                <Price row={row} />
                <Sku value={row.sku} />
              </div>
              <div className="flex items-start justify-end gap-1">
                <EditButton row={row} onPress={() => setEditingId(row.id)} />
                <ToggleButton row={row} />
                <DeleteButton row={row} rows={rows} focusAfter={headerAddRef} />
              </div>
            </li>
          ))}
        </ul>
        <p className={`${QUIET} mt-3`}>
          {t(
            'settings.products.deactivateHelp',
            'Deactivating keeps a product on the {deals} that already use it, but it can no longer be picked on a new one.',
            { deals },
          )}
        </p>
      </RecordList>
      <FormSheet
        open={creating}
        onClose={() => setCreating(false)}
        title={add}
        description={t(
          'settings.products.create.description',
          'Give the product a name and a price. The SKU is optional and cannot be changed after you save.',
        )}
        fields={4}
      >
        <ProductForm
          onClose={() => setCreating(false)}
          onSaved={() => {
            setCreating(false);
            toast(t('settings.products.created', 'Product added'));
            // the empty-state button that opened the sheet is gone once the list has a row, so the sheet has nowhere
            // to hand focus back to: move it to the header button after the sheet has closed
            setTimeout(() => headerAddRef.current?.focus(), 0);
          }}
        />
      </FormSheet>
      <FormSheet
        open={editing !== undefined}
        onClose={() => setEditingId(null)}
        title={t('settings.products.edit.title', 'Edit product')}
        description={t(
          'settings.products.edit.description',
          '{Deals} keep their own amounts. A new name shows on every {deal} that names this product.',
          { Deals: entityLabel('deal', 'many'), deal: deal1 },
        )}
        fields={3}
      >
        {editing ? (
          <ProductForm
            row={editing}
            onClose={() => setEditingId(null)}
            onSaved={() => {
              setEditingId(null);
              toast(t('settings.products.saved', 'Product saved'));
            }}
          />
        ) : null}
      </FormSheet>
    </SettingsPage>
  );
}

function Status({ active }: { active: boolean }) {
  return active ? (
    <Badge variant="success">{t('status.active', 'Active')}</Badge>
  ) : (
    <Badge variant="secondary">{t('settings.products.inactive', 'Inactive')}</Badge>
  );
}

function Sku({ value }: { value: string | null }) {
  return value ? (
    <code
      dir="ltr"
      className="block max-w-[20ch] whitespace-normal wrap-anywhere text-[length:var(--text-sm)]"
    >
      {value}
    </code>
  ) : (
    <span className={QUIET}>{t('settings.products.noSku', 'No SKU')}</span>
  );
}

function Price({ row }: { row: Product }) {
  return (
    <span dir="ltr" className="tabular-nums text-[var(--color-ink)]">
      {formatMoney(row.price_minor, row.currency)}
    </span>
  );
}

function EditButton({ row, onPress }: { row: Product; onPress: () => void }) {
  return (
    <Button
      variant="ghost"
      size="sm"
      onPress={onPress}
      aria-label={t('settings.products.edit.named', 'Edit {name}', { name: row.name })}
    >
      <Icon icon={Pencil} name="Pencil" className="size-4" />
      {t('settings.products.edit', 'Edit')}
    </Button>
  );
}

/** Delete (PADR-107): the shared dialog; the active products, this one left out, may take its place. */
function DeleteButton({
  row,
  rows,
  focusAfter,
}: {
  row: Product;
  rows: readonly Product[];
  focusAfter: RefObject<HTMLButtonElement | null>;
}) {
  const [open, setOpen] = useState(false);
  const calls = settingDeletion('products');
  return (
    <>
      <Button
        variant="ghost"
        size="sm"
        onPress={() => setOpen(true)}
        aria-label={t('settings.products.delete.named', 'Delete {name}', { name: row.name })}
      >
        <Icon icon={Trash2} name="Trash2" className="size-4" />
        {t('settings.products.delete', 'Delete')}
      </Button>
      <DeleteDialog
        open={open}
        onClose={() => setOpen(false)}
        name={row.name}
        thing={t('settings.products.thing', 'product')}
        resource={RESOURCE}
        usage={{ key: [RESOURCE, row.id], load: () => calls.usage(row.id) }}
        remove={(h) => calls.remove(row.id, h)}
        move={{
          options: rows.filter((r) => r.id !== row.id && r.active).map((r) => ({ id: r.id, label: r.name })),
          send: (to, _extra, h) => calls.move(row.id, to, h),
        }}
        fallbackFocus={() => focusAfter.current}
      />
    </>
  );
}

/** Deactivate or Reactivate: a status change that runs at once; a refusal is said under the button. */
function ToggleButton({ row }: { row: Product }) {
  const write = useWrite<ProductBody, Written>({
    resource: RESOURCE,
    recordId: row.id,
    etag: etagOfVersion(row.version),
    place: () => null,
    // nothing was typed here, so the form wording ("what you typed stays") would mislead
    messageFor: (error: ApiError) =>
      error.status === 412
        ? t(
            'settings.products.toggle.changed',
            'Someone else changed this product. Reload to see the latest, then try again.',
          )
        : null,
    send: (body, h) => update(row, body, h),
  });
  const buttonRef = useRef<HTMLButtonElement>(null);
  const deactivate = row.active;
  return (
    <div className="flex flex-col items-end gap-1">
      <Button
        ref={buttonRef}
        variant="ghost"
        size="sm"
        isPending={write.pending}
        onPress={() => void write.submit({ active: !deactivate })}
        aria-label={
          deactivate
            ? t('settings.products.deactivate.named', 'Deactivate {name}', { name: row.name })
            : t('settings.products.reactivate.named', 'Reactivate {name}', { name: row.name })
        }
      >
        {deactivate
          ? write.pending
            ? t('settings.products.deactivating', 'Deactivating…')
            : t('settings.products.deactivate', 'Deactivate')
          : write.pending
            ? t('settings.products.reactivating', 'Reactivating…')
            : t('settings.products.reactivate', 'Reactivate')}
      </Button>
      {write.message ? (
        <>
          <p
            role="alert"
            className="max-w-64 whitespace-normal text-end text-[length:var(--text-xs)] text-[var(--color-danger)]"
          >
            {write.message}
          </p>
          {write.conflict ? (
            // 412: the row was changed elsewhere; read the list again so the next press carries the new version
            <Button
              size="sm"
              variant="outline"
              onPress={() =>
                void write.refresh().then(() => {
                  write.reset();
                  // the Reload button is gone after reset; hand focus back to the toggle
                  buttonRef.current?.focus();
                })
              }
            >
              <Icon icon={RefreshCw} name="RefreshCw" className="size-4" />
              {t('form.reload', 'Reload')}
            </Button>
          ) : null}
        </>
      ) : null}
    </div>
  );
}

function ProductForm({
  row,
  onClose,
  onSaved,
}: {
  /** set for an edit; a create has none */
  row?: Product;
  onClose: () => void;
  onSaved: () => void;
}): ReactNode {
  const edit = row !== undefined;
  const [name, setName] = useState(row?.name ?? '');
  const [sku, setSku] = useState('');
  const [price, setPrice] = useState(row ? moneyInputValue(row.price_minor, row.currency) : '');
  const [currency, setCurrency] = useState(row?.currency ?? '');
  const [errors, setErrors] = useState<{ name?: string; sku?: string; price?: string; currency?: string }>(
    {},
  );
  const [nothing, setNothing] = useState(false);

  const write = useWrite<ProductBody, Written>({
    resource: RESOURCE,
    ...(row ? { recordId: row.id, etag: etagOfVersion(row.version) } : {}),
    deferRefresh: true,
    place,
    fieldWords: productFieldWords,
    send: (body, h) =>
      row
        ? update(row, body, h)
        : api().POST('/v1/products', {
            params: { header: { 'Idempotency-Key': h.idempotencyKey } },
            body: {
              name: body.name ?? '',
              price_minor: body.price_minor ?? 0,
              currency: body.currency ?? '',
              ...(body.sku ? { sku: body.sku } : {}),
            },
          }),
  });

  const clear = (field: keyof typeof errors) => {
    setErrors((e) => ({ ...e, [field]: undefined }));
    setNothing(false);
  };

  const submit = async () => {
    const found: typeof errors = {};
    const trimmed = name.trim();
    const code = normaliseCurrency(currency);
    const skuText = sku.trim();
    if (trimmed === '') found.name = t('settings.products.name.required', 'Enter a name.');
    else if (trimmed.length > NAME_MAX) found.name = productFieldWords('name', 'invalid') ?? '';
    if (!edit && skuText.length > SKU_MAX) found.sku = productFieldWords('sku', 'invalid') ?? '';
    if (!isCurrencyCode(code)) {
      found.currency = t(
        'settings.products.currency.invalid',
        'Enter the three-letter currency code, for example AED.',
      );
    }
    const parsed = parseMoneyInput(price, isCurrencyCode(code) ? code : 'AED');
    if (!parsed.ok) found.price = priceProblem(parsed.reason);
    if (found.name || found.sku || found.price || found.currency) {
      setErrors(found);
      return;
    }
    if (!parsed.ok) return;
    const minor = parsed.minor;
    if (row) {
      const body: ProductBody = {};
      if (trimmed !== row.name) body.name = trimmed;
      // the amount means different things in different currencies: either change sends both
      if (minor !== row.price_minor || code !== row.currency) {
        body.price_minor = minor;
        body.currency = code;
      }
      if (Object.keys(body).length === 0) {
        setNothing(true);
        return;
      }
      const done = await write.submit(body);
      if (done) onSaved();
      return;
    }
    const done = await write.submit({
      name: trimmed,
      price_minor: minor,
      currency: code,
      ...(skuText ? { sku: skuText } : {}),
    });
    if (done) onSaved();
  };

  return (
    <SheetForm
      write={{
        ...write,
        message:
          write.message ??
          (nothing ? t('form.nothingChanged', 'Nothing has changed yet. Change a field first.') : null),
      }}
      submitLabel={edit ? t('form.save', 'Save changes') : t('settings.products.create', 'Add product')}
      pendingLabel={edit ? t('form.saving', 'Saving…') : t('form.creating', 'Creating…')}
      onSubmit={() => void submit()}
      onCancel={onClose}
      // the list is read again; the live row (and its version) reaches this form through its parent
      onReload={() => void write.refresh().then(() => write.reload())}
    >
      <FormField
        name="name"
        label={t('settings.products.name', 'Name')}
        value={name}
        onChange={(value) => {
          setName(value);
          clear('name');
        }}
        error={errors.name}
        autoFocus
        isRequired
        validationBehavior="aria"
      >
        <Input autoComplete="off" />
      </FormField>
      {edit ? (
        <p className={QUIET}>
          {row.sku
            ? t('settings.products.sku.fixed', 'SKU: {sku}. It is fixed and cannot be changed.', {
                sku: row.sku,
              })
            : t('settings.products.sku.none', 'This product has no SKU. One cannot be added later.')}
        </p>
      ) : (
        <FormField
          name="sku"
          label={t('settings.products.sku', 'SKU')}
          description={t(
            'settings.products.sku.help',
            'Optional. Your own code for this product. It cannot be changed after you save.',
          )}
          value={sku}
          onChange={(value) => {
            setSku(value);
            clear('sku');
          }}
          error={errors.sku}
          validationBehavior="aria"
        >
          <Input autoComplete="off" autoCapitalize="none" spellCheck={false} dir="ltr" />
        </FormField>
      )}
      <FormField
        name="price"
        label={t('settings.products.price', 'Price')}
        description={t('settings.products.price.help', 'In the currency’s main unit, for example 2500.50.')}
        value={price}
        onChange={(value) => {
          setPrice(value);
          clear('price');
        }}
        error={errors.price}
        isRequired
        validationBehavior="aria"
      >
        <Input inputMode="decimal" autoComplete="off" dir="ltr" />
      </FormField>
      <FormField
        name="currency"
        label={t('settings.products.currency', 'Currency')}
        description={t('settings.products.currency.help', 'Three letters, for example AED.')}
        value={currency}
        onChange={(value) => {
          setCurrency(value.toUpperCase());
          clear('currency');
        }}
        error={errors.currency}
        isRequired
        validationBehavior="aria"
      >
        <Input maxLength={3} autoComplete="off" dir="ltr" autoCapitalize="characters" spellCheck={false} />
      </FormField>
    </SheetForm>
  );
}
