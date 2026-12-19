import React, { useEffect, useId, useRef, useState } from 'react';

interface Option {
  id: string;
  name: string;
  detail?: string;
  group?: string;
  groupId?: string;
  state?: boolean;
  modalities?: string[];
}

interface SearchPickerProps {
  id: string;
  label: string;
  value: string;
  options: Option[];
  onChange: (id: string) => void;
  type: 'routes' | 'models';
}

const normalize = (value: string) =>
  value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
const modalityLabels: Record<string, string> = {
  text: 'Texto',
  image: 'Imagen',
  audio: 'Audio',
  video: 'Vídeo',
  pdf: 'PDF',
};
const modalityName = (value: string) => modalityLabels[value] ?? value;

function RouteStatus({ active }: { active: boolean }) {
  return (
    <span className={`rp-picker-status ${active ? 'active' : 'inactive'}`}>
      <span className="rp-picker-dot" />
      {active ? 'Activa' : 'Inactiva'}
    </span>
  );
}

export function SearchPicker({ id, label, value, options, onChange, type }: SearchPickerProps) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<'all' | 'active' | 'inactive'>('all');
  const [provider, setProvider] = useState('');
  const [modality, setModality] = useState('all');
  const [highlight, setHighlight] = useState(0);
  const wrapper = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const listId = useId();
  const selected = options.find((option) => option.id === value);
  const providerNames = new Map(
    options.flatMap((option) =>
      option.groupId ? [[option.groupId, option.group || option.groupId] as const] : [],
    ),
  );
  const providers = Array.from(providerNames).sort((a, b) => a[1].localeCompare(b[1], 'es'));
  const providerOptions = options.filter((option) => !provider || option.groupId === provider);
  const availableModalities = Array.from(
    new Set(providerOptions.flatMap((option) => option.modalities ?? [])),
  ).sort((a, b) =>
    a === 'text' ? -1 : b === 'text' ? 1 : modalityName(a).localeCompare(modalityName(b), 'es'),
  );
  const matches = providerOptions.filter((option) => {
    const text = normalize(
      `${option.name} ${option.id} ${option.detail ?? ''} ${option.group ?? ''}`,
    );
    const matchesText = normalize(query.trim())
      .split(/\s+/)
      .every((word) => text.includes(word));
    return (
      matchesText &&
      (type === 'routes'
        ? filter === 'all' ||
          (filter === 'active' && option.state === true) ||
          (filter === 'inactive' && option.state === false)
        : modality === 'all' || Boolean(option.modalities?.includes(modality)))
    );
  });
  const groups =
    type === 'models' ? Array.from(new Set(matches.map((option) => option.groupId ?? ''))) : [''];
  const ordered = groups.flatMap((group) =>
    matches.filter((option) => type === 'routes' || (option.groupId ?? '') === group),
  );
  const shownIndex = Math.min(highlight, Math.max(0, ordered.length - 1));
  const choose = (option: Option) => {
    onChange(option.id);
    setOpen(false);
    trigger.current?.focus();
  };
  const close = () => {
    setOpen(false);
    trigger.current?.focus();
  };
  useEffect(() => {
    if (!open) return;
    search.current?.focus();
    const onOutside = (event: PointerEvent) => {
      if (!wrapper.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener('pointerdown', onOutside);
    return () => document.removeEventListener('pointerdown', onOutside);
  }, [open]);
  useEffect(() => {
    if (open)
      wrapper.current
        ?.querySelector(`[data-picker-index="${shownIndex}"]`)
        ?.scrollIntoView({ block: 'nearest' });
  }, [shownIndex, open]);
  const openPicker = () => {
    setQuery('');
    setFilter('all');
    setProvider('');
    setModality('all');
    setHighlight(0);
    setOpen(true);
  };
  const changeProvider = (next: string) => {
    setProvider(next);
    setHighlight(0);
    if (
      modality !== 'all' &&
      !options.some(
        (option) => (!next || option.groupId === next) && option.modalities?.includes(modality),
      )
    )
      setModality('all');
  };
  return (
    <div
      ref={wrapper}
      className={`rp-search-picker ${type}`}
      onKeyDown={(event) => {
        if (!open) return;
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          close();
        }
        if (event.target instanceof HTMLSelectElement) return;
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
          event.preventDefault();
          setHighlight((index) =>
            Math.max(0, Math.min(ordered.length - 1, index + (event.key === 'ArrowDown' ? 1 : -1))),
          );
        }
        if (event.key === 'Enter' && event.target === search.current && ordered[shownIndex]) {
          event.preventDefault();
          choose(ordered[shownIndex]);
        }
      }}
    >
      <button
        ref={trigger}
        id={id}
        className="rp-picker-trigger input"
        type="button"
        aria-label={`${label}: ${selected?.name ?? 'Seleccionar'}`}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={listId}
        onClick={() => (open ? close() : openPicker())}
      >
        <span className="rp-picker-current">
          <strong>{selected?.name ?? 'Seleccionar'}</strong>
          {type === 'models' && selected?.group && <small>{selected.group}</small>}
        </span>
        <svg
          className="rp-picker-chevron"
          width="13"
          height="13"
          viewBox="0 0 16 16"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.7"
          aria-hidden="true"
        >
          <path d="m4 6 4 4 4-4" />
        </svg>
      </button>
      {open && (
        <div className="rp-picker-panel">
          <div className="rp-picker-search">
            <svg
              width="15"
              height="15"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.7"
              aria-hidden="true"
            >
              <circle cx="10.5" cy="10.5" r="6" />
              <path d="m15 15 5 5" />
            </svg>
            <input
              ref={search}
              className="input"
              value={query}
              onChange={(e) => {
                setQuery(e.target.value);
                setHighlight(0);
              }}
              placeholder={type === 'routes' ? 'Buscar ruta…' : 'Buscar modelo…'}
              aria-label={type === 'routes' ? 'Buscar ruta' : 'Buscar modelo o proveedor'}
              role="combobox"
              aria-expanded="true"
              aria-controls={listId}
              aria-autocomplete="list"
              aria-activedescendant={ordered[shownIndex] ? `${listId}-${shownIndex}` : undefined}
            />
          </div>
          {type === 'routes' ? (
            <div className="rp-picker-filters">
              <button
                type="button"
                className={`rp-picker-filter ${filter === 'all' ? 'selected' : ''}`}
                onClick={() => {
                  setFilter('all');
                  setHighlight(0);
                }}
              >
                Todas
              </button>
              <button
                type="button"
                className={`rp-picker-filter ${filter === 'active' ? 'selected' : ''}`}
                onClick={() => {
                  setFilter('active');
                  setHighlight(0);
                }}
              >
                Activas
              </button>
              <button
                type="button"
                className={`rp-picker-filter ${filter === 'inactive' ? 'selected' : ''}`}
                onClick={() => {
                  setFilter('inactive');
                  setHighlight(0);
                }}
              >
                Inactivas
              </button>
              <span className="mono">{matches.length}</span>
            </div>
          ) : (
            <div className="rp-model-filters">
              <label className="rp-model-filter-label" htmlFor={`${id}-provider`}>
                Proveedor
              </label>
              <select
                id={`${id}-provider`}
                className="input"
                value={provider}
                onChange={(e) => changeProvider(e.target.value)}
              >
                <option value="">Todos los proveedores</option>
                {providers.map(([providerId, name]) => (
                  <option value={providerId} key={providerId}>
                    {name}
                  </option>
                ))}
              </select>
              <label className="rp-model-filter-label" htmlFor={`${id}-modality`}>
                Modalidad de entrada
              </label>
              <select
                id={`${id}-modality`}
                className="input"
                value={modality}
                onChange={(e) => {
                  setModality(e.target.value);
                  setHighlight(0);
                }}
              >
                <option value="all">Todas las modalidades</option>
                {availableModalities.map((value) => (
                  <option value={value} key={value}>
                    {modalityName(value)}
                  </option>
                ))}
              </select>
              <span className="rp-model-result-count">
                {matches.length} {matches.length === 1 ? 'modelo' : 'modelos'}
              </span>
            </div>
          )}
          <div className="rp-picker-options" id={listId} role="listbox" aria-label={label}>
            {!matches.length && <p className="rp-picker-empty">No hay resultados.</p>}
            {groups.map((group) => (
              <React.Fragment key={group}>
                {type === 'models' && (
                  <span className="rp-picker-group">{providerNames.get(group) || group}</span>
                )}
                {ordered
                  .filter((option) => type === 'routes' || (option.groupId ?? '') === group)
                  .map((option) => {
                    const index = ordered.indexOf(option);
                    const extras = option.modalities?.filter((m) => m !== 'text') ?? [];
                    const tag = modality !== 'all' && modality !== 'text' ? modality : extras[0];
                    return (
                      <button
                        type="button"
                        id={`${listId}-${index}`}
                        key={option.id}
                        role="option"
                        aria-selected={option.id === value}
                        data-picker-index={index}
                        className={`rp-picker-option ${shownIndex === index ? 'highlighted' : ''} ${option.id === value ? 'chosen' : ''}`}
                        onMouseEnter={() => setHighlight(index)}
                        onClick={() => choose(option)}
                      >
                        <span className="rp-picker-check" aria-hidden="true">
                          {option.id === value ? '✓' : ''}
                        </span>
                        <span className="rp-picker-option-text">
                          <strong>{option.name}</strong>
                          <small className="mono">{option.detail ?? option.id}</small>
                        </span>
                        {type === 'routes' && option.state !== undefined ? (
                          <RouteStatus active={option.state} />
                        ) : tag ? (
                          <span
                            className="meta-tag"
                            aria-label={extras.map(modalityName).join(', ')}
                          >
                            {modalityName(tag)}
                            {modality === 'all' && extras.length > 1
                              ? ` +${extras.length - 1}`
                              : ''}
                          </span>
                        ) : null}
                      </button>
                    );
                  })}
              </React.Fragment>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
