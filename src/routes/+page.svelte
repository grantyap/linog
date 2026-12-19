<script module lang="ts">
	import * as maplibregl from 'maplibre-gl';
	import maplibreWorkerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url';

	maplibregl.setWorkerUrl(maplibreWorkerUrl);
</script>

<script lang="ts">
	import linogLogo from '#lib/assets/Linog.ph logo.svg';
	import * as Accordion from '#lib/components/ui/accordion/index.ts';
	import Button from '#lib/components/ui/button/button.svelte';
	import * as Empty from '#lib/components/ui/empty/index.ts';
	import * as Select from '#lib/components/ui/select/index.ts';
	import { Skeleton } from '#lib/components/ui/skeleton/index.ts';
	import { Spinner } from '#lib/components/ui/spinner/index.ts';
	import { formatDateWithTimezone, timeAgo } from '#lib/datetime.ts';
	import { fetchEarthquakeFeed } from '#lib/feed.ts';
	import type { EarthquakeData } from '#lib/usgs/schema.ts';
	import { cn } from '#lib/utils.ts';
	import { EarthIcon, ExternalLinkIcon, LocateIcon, SearchIcon } from '@lucide/svelte';
	import { createVirtualizer } from '@tanstack/svelte-virtual';
	import { formatHex, oklch, parse, type Color, type Oklch } from 'culori';
	import { mode } from 'mode-watcher';
	import { onMount } from 'svelte';
	import { CircleLayer, GeoJSON, MapLibre } from 'svelte-maplibre';
	import type { PageProps } from './$types';

	const CENTER = [121.774, 12.8797] satisfies [number, number];
	const REFRESH_INTERVAL_MS = 60 * 1000;

	const { data }: PageProps = $props();
	type Feature = EarthquakeData['features'][number];

	let now = $state(new Date());

	const timeFilterOptions = [
		{ value: 'pastHour', label: 'Past hour', durationMs: 1000 * 60 * 60 },
		{ value: 'past6Hours', label: 'Past 6 hours', durationMs: 1000 * 60 * 60 * 6 },
		{ value: 'past24Hours', label: 'Past 24 hours', durationMs: 1000 * 60 * 60 * 24 },
		{ value: 'past3Days', label: 'Past 3 days', durationMs: 1000 * 60 * 60 * 24 * 3 },
		{ value: 'past7Days', label: 'Past 7 days', durationMs: 1000 * 60 * 60 * 24 * 7 },
		{ value: 'past2Weeks', label: 'Past 2 weeks', durationMs: 1000 * 60 * 60 * 24 * 14 },
		{ value: 'pastMonth', label: 'Past month', durationMs: 1000 * 60 * 60 * 24 * 30 }
	] as const;

	// TODO: Keep this state in the URL.
	let timeFilter = $state<(typeof timeFilterOptions)[number]['value']>('past24Hours');
	let timeFilterTriggerContent = $derived(
		timeFilterOptions.find((f) => f.value === timeFilter)?.label ?? ''
	);

	const magnitudeFilterOptions = [
		{ value: 'all', label: 'M1.0+', minMag: Number.NEGATIVE_INFINITY },
		{ value: 'M2.5+', label: 'M2.5+', minMag: 2.5 },
		{ value: 'M4.5+', label: 'M4.5+', minMag: 4.5 },
		{ value: 'M6.5+', label: 'M6.5+', minMag: 6.5 }
	] as const;

	let magnitudeFilter = $state<(typeof magnitudeFilterOptions)[number]['value']>('M2.5+');
	let magnitudeFilterTriggerContent = $derived(
		magnitudeFilterOptions.find((option) => option.value === magnitudeFilter)?.label ?? ''
	);

	const sortOptions = [
		{
			value: 'newest',
			label: 'Newest',
			sort: (a: Feature, b: Feature) => {
				return b.properties.time - a.properties.time;
			}
		},
		{
			value: 'largestMagnitude',
			label: 'Largest magnitude',
			sort: (a: Feature, b: Feature) => {
				return (b.properties.mag ?? 0) - (a.properties.mag ?? 0);
			}
		}
	] as const;

	// TODO: Keep this state in the URL.
	let sort = $state<(typeof sortOptions)[number]['value']>('newest');
	let sortTriggerContent = $derived(sortOptions.find((f) => f.value === sort)?.label ?? '');

	let usgsIsRefreshing = $state(true);
	let phivolcsIsRefreshing = $state(true);
	const isRefreshing = $derived(usgsIsRefreshing || phivolcsIsRefreshing);

	let usgsEarthquakes = $state<EarthquakeData | null>(null);
	let usgsLastModified = $state<string | null>(null);
	let phivolcsEarthquakes = $state<EarthquakeData | null>(null);
	let phivolcsLastModified = $state<string | null>(null);

	onMount(() => {
		data.usgsPromise
			.then((result) => {
				if (result.data) {
					usgsEarthquakes = result.data;
					usgsLastModified = result.lastModified;
				}
			})
			.finally(() => {
				usgsIsRefreshing = false;
			});

		data.phivolcsPromise
			.then((result) => {
				if (result.data) {
					phivolcsEarthquakes = result.data;
					phivolcsLastModified = result.lastModified;
				}
			})
			.finally(() => {
				phivolcsIsRefreshing = false;
			});
	});

	const lastModified = $derived(
		[usgsLastModified, phivolcsLastModified]
			.filter((value): value is string => !!value)
			.map((value) => ({ value, ms: Date.parse(value) }))
			.filter((entry) => !Number.isNaN(entry.ms))
			.toSorted((a, b) => b.ms - a.ms)
			.at(0)?.value
	);

	$effect(() => {
		const controller = new AbortController();
		const id = setInterval(() => {
			now = new Date();
			usgsIsRefreshing = true;
			phivolcsIsRefreshing = true;

			fetchEarthquakeFeed(fetch, '/api/earthquakes/usgs', {
				ifModifiedSince: usgsLastModified,
				signal: controller.signal
			})
				.then((result) => {
					if (result.data) {
						usgsEarthquakes = result.data;
						usgsLastModified = result.lastModified;
					}
				})
				.finally(() => {
					usgsIsRefreshing = false;
				});

			fetchEarthquakeFeed(fetch, '/api/earthquakes/phivolcs', {
				ifModifiedSince: phivolcsLastModified,
				signal: controller.signal
			})
				.then((result) => {
					if (result.data) {
						phivolcsEarthquakes = result.data;
						phivolcsLastModified = result.lastModified;
					}
				})
				.finally(() => {
					phivolcsIsRefreshing = false;
				});
		}, REFRESH_INTERVAL_MS);

		return () => {
			controller.abort();
			clearInterval(id);
		};
	});

	const baseEarthquakes = $derived.by(() => {
		const timeOption = timeFilterOptions.find((o) => o.value === timeFilter);
		const magOption = magnitudeFilterOptions.find((o) => o.value === magnitudeFilter);
		const sortOption = sortOptions.find((o) => o.value === sort);
		if (!timeOption || !magOption) return [];

		const cutoffMs = now.getTime() - timeOption.durationMs;
		const filtered = [
			...(usgsEarthquakes?.features ?? []),
			...(phivolcsEarthquakes?.features ?? [])
		].filter((f) => f.properties.time > cutoffMs && (f.properties.mag ?? 0) >= magOption.minMag);

		return sortOption ? filtered.toSorted(sortOption.sort) : filtered;
	});

	const filteredEarthquakes = $derived(
		baseEarthquakes.map((f) => {
			const selected = selectedFeature === f.properties.url;
			const normalizedMagnitude = normalizeMagnitude(f.properties.mag ?? 0);
			return {
				...f,
				properties: {
					...f.properties,
					selected,
					normalizedMagnitude,
					color: calculateColorForFeature(f, selected)
				},
				id: f.properties.url
			};
		})
	);
	const filteredFeatureCollection: GeoJSON.FeatureCollection = $derived({
		type: 'FeatureCollection',
		features: filteredEarthquakes
	});

	function getMagnitudeColor(mag: number) {
		const asClassValue = ({
			foregroundLight,
			foregroundDark,
			backgroundLight,
			backgroundDark
		}: {
			foregroundLight: string;
			foregroundDark: string;
			backgroundLight: string;
			backgroundDark: string;
		}) => {
			return [
				`--magnitude-fg-color: var(${foregroundLight})`,
				`--magnitude-fg-color-dark: var(${foregroundDark})`,
				`--magnitude-bg-color: var(${backgroundLight})`,
				`--magnitude-bg-color-dark: var(${backgroundDark})`
			].join('; ');
		};

		if (mag < 2) {
			return asClassValue({
				foregroundLight: '--color-green-600',
				foregroundDark: '--color-green-200',
				backgroundLight: '--color-green-200',
				backgroundDark: '--color-green-800'
			});
		}
		if (mag < 4) {
			return asClassValue({
				foregroundLight: '--color-yellow-600',
				foregroundDark: '--color-yellow-200',
				backgroundLight: '--color-yellow-200',
				backgroundDark: '--color-yellow-800'
			});
		}
		if (mag < 6) {
			return asClassValue({
				foregroundLight: '--color-orange-600',
				foregroundDark: '--color-orange-200',
				backgroundLight: '--color-orange-200',
				backgroundDark: '--color-orange-800'
			});
		}
		if (mag < 8) {
			return asClassValue({
				foregroundLight: '--color-red-600',
				foregroundDark: '--color-red-200',
				backgroundLight: '--color-red-200',
				backgroundDark: '--color-red-800'
			});
		}
		return asClassValue({
			foregroundLight: '--color-purple-600',
			foregroundDark: '--color-purple-200',
			backgroundLight: '--color-purple-200',
			backgroundDark: '--color-purple-800'
		});
	}

	function asIntensity(value: number) {
		if (value >= 10) {
			return 'X';
		}
		if (value >= 9) {
			return 'IX';
		}
		if (value >= 8) {
			return 'VIII';
		}
		if (value >= 7) {
			return 'VII';
		}
		if (value >= 6) {
			return 'VI';
		}
		if (value >= 5) {
			return 'V';
		}
		if (value >= 4) {
			return 'IV';
		}
		if (value >= 3) {
			return 'III';
		}
		if (value >= 2) {
			return 'II';
		}
		return 'I';
	}

	let selectedFeature = $state<string>();
	let scrollWrapperRef = $state<HTMLDivElement | null>(null);
	let accordionRef = $state<HTMLElement | null>(null);
	const rowVirtualizer = $derived(
		createVirtualizer({
			count: filteredEarthquakes.length,
			getScrollElement: scrollWrapperRef ? () => scrollWrapperRef : () => null,
			estimateSize: () => 293,
			getItemKey: (index) => filteredEarthquakes[index].properties.url ?? index
		})
	);

	let virtualItemEls = $state<HTMLDivElement[]>([]);
	let resizeObserver = $state<ResizeObserver | null>(null);

	onMount(() => {
		resizeObserver = new ResizeObserver((entries) => {
			for (const entry of entries) {
				if (entry.target instanceof HTMLElement) {
					$rowVirtualizer.measureElement(entry.target);
				}
			}
		});

		return () => {
			resizeObserver?.disconnect();
		};
	});

	$effect(() => {
		if (!resizeObserver) {
			return;
		}

		for (const el of virtualItemEls) {
			if (el) {
				resizeObserver.observe(el);
			}
		}

		return () => {
			for (const el of virtualItemEls) {
				if (el) {
					resizeObserver?.unobserve(el);
				}
			}
		};
	});

	async function scrollToFeature(id: string) {
		if (!rowVirtualizer) {
			return;
		}

		$rowVirtualizer.scrollToIndex(
			filteredEarthquakes.findIndex((f) => f.properties.url === id),
			{
				align: 'start',
				behavior: 'auto'
			}
		);
	}

	function normalizeMagnitude(magnitude: number) {
		return (magnitude - 1) / (9 - 1);
	}

	const colors = (() => {
		// Cache colors to avoid asking the document for them every time.
		let unselectedColor: Oklch | null = null;
		let selectedColor: Oklch | null = null;

		const getAndParseColor = (cssVariable: string) => {
			const styles = getComputedStyle(document.documentElement);
			const colorString = styles.getPropertyValue(cssVariable);
			const color = parse(colorString);

			const isOklch = (color: Color): color is Oklch => {
				return color.mode === 'oklch';
			};

			if (!color || !isOklch(color)) {
				throw new Error(`Error parsing color: ${colorString}`);
			}

			return color;
		};

		return {
			get unselectedColor() {
				unselectedColor ??= getAndParseColor('--color-orange-500');
				return unselectedColor;
			},
			get selectedColor() {
				selectedColor ??= getAndParseColor('--color-blue-500');
				return selectedColor;
			}
		};
	})();

	function calculateColorForFeature(feature: Feature, selected: boolean) {
		const normalizedMagnitude = normalizeMagnitude(feature.properties.mag ?? 0);
		const maxLightness = 1.5;
		const minLightness = 0;
		const invertedLightness =
			(maxLightness - minLightness) * (1 - normalizedMagnitude + minLightness);

		const color = selected
			? colors.selectedColor
			: oklch({
					mode: 'oklch',
					l: invertedLightness,
					c: colors.unselectedColor?.c ?? 0,
					h: colors.unselectedColor?.h ?? 0
				});
		const colorHex = formatHex(color);

		return colorHex;
	}

	const dateStyle: Intl.DateTimeFormatOptions['dateStyle'] = 'short';
	const timeStyle: Intl.DateTimeFormatOptions['timeStyle'] = 'long';
	const clientDateFormatter = new Intl.DateTimeFormat(undefined, {
		dateStyle,
		timeStyle
	});
	const localDateFormatter = new Intl.DateTimeFormat(undefined, {
		timeZone: 'Asia/Manila',
		dateStyle,
		timeStyle
	});

	let map = $state<maplibregl.Map>();
</script>

<svelte:head>
	<title>Linog - Live Earthquake Map</title>
</svelte:head>

<div class="flex h-[100dvh] w-full flex-col-reverse overflow-auto md:flex-row">
	<div class="@container/panel flex min-h-0 flex-1 flex-col">
		<div class="p-4">
			<div
				class="flex flex-col-reverse items-start justify-between gap-x-6 gap-y-2 @md/panel:flex-row"
			>
				<div class="grow">
					<h1 class="text-xs font-medium text-muted-foreground">
						PHIVOLCS and USGS All Earthquakes, Past Month
					</h1>
					<p class="text-xs text-muted-foreground">
						<span class="mr-1">
							{#if lastModified}
								Last updated {clientDateFormatter.format(new Date(lastModified))}
							{:else}
								Updating&hellip;
							{/if}
						</span>
						{#if isRefreshing}
							<Spinner class="inline h-[1lh] align-text-bottom" aria-hidden="true" />
						{/if}
					</p>
				</div>
				<img src={linogLogo} alt="Linog logo" class="h-4 shrink @md/panel:h-8 dark:invert" />
			</div>
			<p class="my-2 text-sm">
				<span class="font-bold">
					{(
						(usgsEarthquakes?.metadata.count ?? 0) + (phivolcsEarthquakes?.metadata.count ?? 0)
					).toLocaleString()}
				</span>
				in the past month
			</p>
			<div class="flex flex-col flex-wrap gap-2 @xs/panel:flex-row">
				<Select.Root type="single" bind:value={timeFilter}>
					<Select.Trigger
						class={cn('w-full flex-1', !timeFilterTriggerContent && 'text-muted-foreground')}
					>
						{timeFilterTriggerContent}
					</Select.Trigger>
					<Select.Content>
						{#each timeFilterOptions as option (option.value)}
							<Select.Item value={option.value}>{option.label}</Select.Item>
						{/each}
					</Select.Content>
				</Select.Root>
				<Select.Root type="single" bind:value={magnitudeFilter}>
					<Select.Trigger
						class={cn('w-full flex-1', !magnitudeFilterTriggerContent && 'text-muted-foreground')}
					>
						{magnitudeFilterTriggerContent}
					</Select.Trigger>
					<Select.Content>
						{#each magnitudeFilterOptions as option (option.value)}
							<Select.Item value={option.value}>{option.label}</Select.Item>
						{/each}
					</Select.Content>
				</Select.Root>
				<Select.Root type="single" bind:value={sort}>
					<Select.Trigger
						class={cn('w-full flex-1', !sortTriggerContent && 'text-muted-foreground')}
					>
						{sortTriggerContent}
					</Select.Trigger>
					<Select.Content>
						{#each sortOptions as option (option.value)}
							<Select.Item value={option.value}>{option.label}</Select.Item>
						{/each}
					</Select.Content>
				</Select.Root>
			</div>
		</div>
		{#if (usgsEarthquakes?.features.length ?? 0) + (phivolcsEarthquakes?.features.length ?? 0) === 0}
			{#if isRefreshing}
				<div class="flex flex-col gap-1 overflow-y-auto px-4">
					{#each Array(4).fill(0)}
						<Skeleton class="h-17 w-full shrink-0" />
					{/each}
				</div>
			{:else}
				<Empty.Root class="select-none">
					<Empty.Header>
						<Empty.Media variant="icon">
							<EarthIcon />
						</Empty.Media>
						<Empty.Title>No data</Empty.Title>
						<Empty.Description>
							There is no earthquake data available at this time.
						</Empty.Description>
					</Empty.Header>
				</Empty.Root>
			{/if}
		{:else if filteredEarthquakes.length === 0}
			<Empty.Root class="select-none">
				<Empty.Header>
					<Empty.Media variant="icon">
						<SearchIcon />
					</Empty.Media>
					<Empty.Title>No data</Empty.Title>
					<Empty.Description>No data matches the filters.</Empty.Description>
				</Empty.Header>
			</Empty.Root>
		{:else}
			<div bind:this={scrollWrapperRef} class="flex-1 overflow-auto px-4 pb-4">
				<Accordion.Root
					bind:ref={accordionRef}
					type="single"
					bind:value={
						() => selectedFeature,
						(id) => {
							const previousScrollTop = $rowVirtualizer.scrollOffset;
							selectedFeature = id;

							if (previousScrollTop) {
								$rowVirtualizer.scrollToOffset(previousScrollTop);
							}

							if (selectedFeature) {
								scrollToFeature(selectedFeature);
							}
						}
					}
					onValueChange={(e) => {
						if (!e) {
							return;
						}

						const feature = filteredEarthquakes.find((f) => f.properties.url === e);
						if (!feature) {
							return;
						}

						map?.flyTo({
							center: [feature.geometry.coordinates[0], feature.geometry.coordinates[1]],
							zoom: 8
						});
					}}
					class="relative [&>li]:not-first:mt-2"
					style="height: {$rowVirtualizer.getTotalSize()}px"
				>
					{#each $rowVirtualizer.getVirtualItems() as item (item.key)}
						{@const feature = filteredEarthquakes.at(item.index)}
						{#if feature}
							{@const time = new Date(feature.properties.time)}
							<Accordion.Item
								bind:ref={
									() => virtualItemEls[item.index] ?? null,
									(ref) => (virtualItemEls[item.index] = ref)
								}
								value={feature.properties.url}
								class="absolute top-0 left-0 w-full"
								style="transform: translateY({item.start}px);"
								data-index={item.index}
							>
								<Accordion.Trigger class="group flex items-center gap-4 !no-underline">
									<div class="relative">
										<div
											class="rounded-md bg-(--magnitude-bg-color) px-1.5 py-0.5 text-2xl font-medium tracking-tight text-(--magnitude-fg-color) dark:bg-(--magnitude-bg-color-dark) dark:text-(--magnitude-fg-color-dark)"
											style={getMagnitudeColor(feature.properties.mag ?? 0)}
											aria-label="Magnitude {(feature.properties.mag ?? 0).toFixed(1)} -"
										>
											{(feature.properties.mag ?? 0).toFixed(1)}
										</div>
										{#if feature.properties.mmi}
											<div
												class="absolute -right-2 -bottom-3 rounded border border-(--magnitude-fg-color)/50 bg-(--magnitude-bg-color) px-0.5 text-xs font-bold text-(--magnitude-fg-color) shadow-md dark:bg-(--magnitude-bg-color-dark) dark:text-(--magnitude-fg-color-dark)"
												style={getMagnitudeColor(feature.properties.mmi ?? 0)}
												aria-label="Intensity - {asIntensity(feature.properties.mmi)}"
											>
												{asIntensity(feature.properties.mmi)}
											</div>
										{/if}
									</div>
									<div class="flex-1">
										<div class="font-medium group-hover:underline">
											{feature.properties.place}
										</div>
										<div class="text-xs font-normal text-muted-foreground">
											{formatDateWithTimezone(time, clientDateFormatter)}
										</div>
									</div>
								</Accordion.Trigger>
								<Accordion.Content hiddenUntilFound class="space-y-2">
									<dl
										class="[&_dt]:text-xs [&_dt]:font-medium [&_dt]:text-muted-foreground [&_dt]:not-first:mt-2 [&dd]:text-sm"
									>
										<dt>Local time</dt>
										<dd>
											<div>
												{localDateFormatter.format(time)} (UTC+08:00)
											</div>
											<div>
												{timeAgo(time, now)}
											</div>
										</dd>
										<dt>Location</dt>
										<dd class="tabular-nums">
											{feature.geometry.coordinates[1].toFixed(3)}&deg;N
											{feature.geometry.coordinates[0].toFixed(3)}&deg;E
										</dd>
										<dt>Depth</dt>
										<dd>{feature.geometry.coordinates[2].toFixed(1)} km</dd>
									</dl>
									<div class="flex flex-wrap items-center gap-2">
										<Button
											onclick={() => {
												map?.flyTo({
													center: [
														feature.geometry.coordinates[0],
														feature.geometry.coordinates[1]
													] satisfies [number, number],
													zoom: 8
												});
											}}
										>
											<LocateIcon />
											Locate
										</Button>
										<Button href={feature.properties.url} target="_blank" variant="link">
											More details
											<ExternalLinkIcon aria-hidden="true" />
										</Button>
									</div>
								</Accordion.Content>
							</Accordion.Item>
						{/if}
					{/each}
				</Accordion.Root>
				{#if isRefreshing}
					<div class="relative h-17 w-full shrink-0">
						<Spinner class="absolute top-1/2 left-1/2 -translate-1/2 animate-spin" />
					</div>
				{/if}
			</div>
		{/if}
		<p class="mx-2 my-1 text-center text-xs text-muted-foreground">
			<a href="https://grantyap.com" target="_blank" class="underline">
				Grant Yap <ExternalLinkIcon class="inline-block size-3 align-baseline" aria-hidden="true" />
			</a>
			&middot; Data from
			<a href="https://earthquake.phivolcs.dost.gov.ph/" target="_blank" class="underline">
				PHIVOLCS
				<ExternalLinkIcon class="inline-block size-3 align-baseline" aria-hidden="true" />
			</a>
			and
			<a href="https://earthquake.usgs.gov/earthquakes/map/" target="_blank" class="underline">
				U.S. Geological Survey
				<ExternalLinkIcon class="inline-block size-3 align-baseline" aria-hidden="true" />
			</a>
		</p>
	</div>
	<div style="--min-lightness: 0%; --max-lightness: 150%" class="md:flex-2">
		<MapLibre
			bind:map
			center={CENTER}
			zoom={5}
			class="h-[40svh] md:h-full"
			standardControls
			style={mode.current === 'light'
				? 'https://basemaps.cartocdn.com/gl/positron-gl-style/style.json'
				: 'https://basemaps.cartocdn.com/gl/dark-matter-gl-style/style.json'}
		>
			<GeoJSON data={filteredFeatureCollection}>
				<CircleLayer
					paint={{
						'circle-color': ['get', 'color'],
						'circle-radius': ['*', ['get', 'normalizedMagnitude'], 20],
						'circle-opacity': 0.8
					}}
					onclick={async (e) => {
						if (!e.features || e.features.length === 0) {
							return;
						}

						const featureUrls = e.features
							.map((f) => f.properties?.url)
							.filter((url): url is string => typeof url === 'string');

						if (featureUrls.length === 0) {
							return;
						}

						let nextFeatureUrl: string;
						if (selectedFeature && featureUrls.includes(selectedFeature)) {
							// Cycle through the list of features so users can select the ones behind them.
							const currentIndex = featureUrls.indexOf(selectedFeature);
							const nextIndex = (currentIndex + 1) % featureUrls.length;
							nextFeatureUrl = featureUrls[nextIndex];
						} else {
							// If no feature is selected or the selected feature is not in the current click,
							// select the first one.
							nextFeatureUrl = featureUrls[0];
						}

						selectedFeature = nextFeatureUrl;
						scrollToFeature(nextFeatureUrl);
					}}
				/>
			</GeoJSON>
		</MapLibre>
	</div>
</div>
