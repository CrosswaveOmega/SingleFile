/*
 * Local modification for SingleFile: collects the metadata found in a page and
 * writes it at the top of the saved HTML file, as a readable block at the top of
 * <body> and as machine-readable JSON at the top of <head>.
 *
 * This file is distributed under the same license as SingleFile (GNU AGPL v3 or later).
 */

const METADATA_ELEMENT_ID = "singlefile-saved-metadata";
const METADATA_JSON_ID = "singlefile-saved-metadata-json";
const METADATA_VERSION = 1;
const MAX_VALUE_LENGTH = 2000;

const GROUPS = [
	{ key: "citation", label: "Citation (Highwire / Google Scholar)", test: name => /^citation_/i.test(name) },
	{ key: "dublinCore", label: "Dublin Core", test: name => /^(dc|dcterms|dct|eprints)[.:]/i.test(name) },
	{ key: "prism", label: "PRISM", test: name => /^prism[.:]/i.test(name) },
	{ key: "openGraph", label: "Open Graph", test: name => /^(og|article|book|profile|music|video|fb|product):/i.test(name) },
	{ key: "twitter", label: "Twitter / X card", test: name => /^twitter:/i.test(name) },
	{ key: "general", label: "General meta tags", test: () => true }
];
const SKIPPED_META_NAMES = new Set(["viewport", "theme-color", "color-scheme", "referrer", "format-detection", "msapplication-tilecolor", "msapplication-config", "apple-mobile-web-app-capable", "apple-mobile-web-app-status-bar-style", "mobile-web-app-capable", "handheldfriendly", "mobileoptimized"]);
const LINK_RELS = ["canonical", "author", "license", "alternate", "shortlink", "cite-as", "describedby", "amphtml", "publisher", "me"];
const DOI_REGEXP = /\b(10\.\d{4,9}\/[^\s"<>?#]+)/i;

export {
	extractMetadata,
	insertMetadata,
	countMetadataFields
};

function extractMetadata(doc, pageURL, saveDate) {
	const metadata = {
		version: METADATA_VERSION,
		savedWith: "SingleFile (local build)",
		saved: {
			url: pageURL,
			title: clean(doc.title),
			date: (saveDate instanceof Date ? saveDate : new Date()).toISOString(),
			language: clean(doc.documentElement.getAttribute("lang")) || undefined,
			charset: doc.characterSet || undefined,
			contentType: doc.contentType || undefined,
			lastModified: doc.lastModified || undefined
		},
		meta: {},
		links: [],
		jsonLd: [],
		identifiers: {}
	};
	GROUPS.forEach(group => metadata.meta[group.key] = {});
	doc.querySelectorAll("meta").forEach(metaElement => {
		const name = clean(metaElement.getAttribute("name") || metaElement.getAttribute("property") || metaElement.getAttribute("itemprop"));
		const content = clean(metaElement.getAttribute("content"));
		if (name && content && !SKIPPED_META_NAMES.has(name.toLowerCase()) && !metaElement.closest("[class*=singlefile]")) {
			const group = GROUPS.find(group => group.test(name));
			addValue(metadata.meta[group.key], name, content);
		}
	});
	doc.querySelectorAll("link[rel][href]").forEach(linkElement => {
		const rels = (linkElement.getAttribute("rel") || "").toLowerCase().split(/\s+/);
		const rel = rels.find(rel => LINK_RELS.includes(rel));
		if (rel) {
			const type = linkElement.getAttribute("type");
			if (rel == "alternate" && !(linkElement.hreflang || /rss|atom|json|xml|pdf/i.test(type || ""))) {
				return;
			}
			const link = { rel, href: linkElement.href };
			if (type) {
				link.type = type;
			}
			if (linkElement.hreflang) {
				link.hreflang = linkElement.hreflang;
			}
			if (linkElement.title) {
				link.title = clean(linkElement.title);
			}
			if (!metadata.links.some(existing => existing.rel == link.rel && existing.href == link.href)) {
				metadata.links.push(link);
			}
		}
	});
	doc.querySelectorAll("script[type='application/ld+json' i]").forEach(scriptElement => {
		try {
			metadata.jsonLd.push(JSON.parse(scriptElement.textContent));
			// eslint-disable-next-line no-unused-vars
		} catch (error) {
			// ignored: invalid JSON-LD
		}
	});
	const doi = findDOI(metadata, pageURL);
	if (doi) {
		metadata.identifiers.doi = doi;
	}
	const isbn = getFirst(metadata.meta.citation, "citation_isbn") || getFirst(metadata.meta.openGraph, "book:isbn");
	if (isbn) {
		metadata.identifiers.isbn = isbn;
	}
	const issn = getFirst(metadata.meta.citation, "citation_issn") || getFirst(metadata.meta.prism, "prism.issn");
	if (issn) {
		metadata.identifiers.issn = issn;
	}
	metadata.summary = getSummary(metadata);
	GROUPS.forEach(group => {
		if (!Object.keys(metadata.meta[group.key]).length) {
			delete metadata.meta[group.key];
		}
	});
	removeUndefined(metadata.saved);
	return metadata;
}

function countMetadataFields(metadata) {
	let count = 0;
	Object.values(metadata.meta).forEach(group => count += Object.keys(group).length);
	return count + metadata.links.length + metadata.jsonLd.length + Object.keys(metadata.identifiers).length;
}

function insertMetadata(doc, metadata) {
	if (!doc || !doc.documentElement) {
		return false;
	}
	let head = doc.head;
	if (!head) {
		head = doc.createElement("head");
		doc.documentElement.insertBefore(head, doc.documentElement.firstChild);
	}
	doc.querySelectorAll("#" + METADATA_JSON_ID + ", #" + METADATA_ELEMENT_ID).forEach(element => element.remove());
	const jsonElement = doc.createElement("script");
	jsonElement.type = "application/json";
	jsonElement.id = METADATA_JSON_ID;
	// "<" is escaped so the JSON can never close the script element
	jsonElement.textContent = JSON.stringify(metadata, null, 1).replace(/</g, "\\u003c");
	// placed after <meta charset> so the charset declaration stays within the first 1024 bytes
	const charsetElement = head.querySelector("meta[charset]");
	head.insertBefore(jsonElement, charsetElement && charsetElement.parentElement == head ? charsetElement.nextSibling : head.firstChild);
	const body = doc.body;
	if (body && body.tagName.toLowerCase() == "body") {
		body.insertBefore(createVisibleBlock(doc, metadata), body.firstChild);
	}
	return true;
}

function createVisibleBlock(doc, metadata) {
	const container = doc.createElement("div");
	container.id = METADATA_ELEMENT_ID;
	container.setAttribute("lang", "en");
	container.setAttribute("dir", "ltr");
	const style = doc.createElement("style");
	const scope = "#" + METADATA_ELEMENT_ID;
	style.textContent = `
${scope}, ${scope} * { all: revert; box-sizing: border-box !important; }
${scope} { display: block !important; position: relative !important; z-index: 2147483646 !important; margin: 0 !important; padding: 8px 12px !important; background: #f6f7f9 !important; color: #1d1f23 !important; border-bottom: 1px solid #d0d4da !important; font: 13px/1.45 system-ui, -apple-system, "Segoe UI", sans-serif !important; text-align: left !important; }
${scope} summary { cursor: pointer !important; font-weight: 600 !important; }
${scope} summary span { font-weight: 400 !important; color: #5a606b !important; }
${scope} h3 { font-size: 12px !important; text-transform: uppercase !important; letter-spacing: .04em !important; color: #5a606b !important; margin: 14px 0 4px !important; }
${scope} table { border-collapse: collapse !important; width: 100% !important; table-layout: fixed !important; }
${scope} th, ${scope} td { border-top: 1px solid #e2e5ea !important; padding: 3px 6px !important; vertical-align: top !important; text-align: left !important; overflow-wrap: anywhere !important; }
${scope} th { width: 28% !important; font-weight: 500 !important; color: #3b4048 !important; font-family: ui-monospace, Menlo, Consolas, monospace !important; font-size: 12px !important; }
${scope} a { color: #0b57d0 !important; text-decoration: underline !important; }
${scope} pre { margin: 0 !important; white-space: pre-wrap !important; font: 11px/1.4 ui-monospace, Menlo, Consolas, monospace !important; max-height: 320px !important; overflow: auto !important; }
@media (prefers-color-scheme: dark) {
	${scope} { background: #1f2125 !important; color: #e6e8eb !important; border-bottom-color: #3a3e45 !important; }
	${scope} summary span, ${scope} h3 { color: #9aa1ac !important; }
	${scope} th { color: #c5cad2 !important; }
	${scope} th, ${scope} td { border-top-color: #33363c !important; }
	${scope} a { color: #8ab4f8 !important; }
}
@media print { ${scope} { display: none !important; } }`;
	container.appendChild(style);
	const details = doc.createElement("details");
	container.appendChild(details);
	const summary = doc.createElement("summary");
	summary.textContent = "Saved page metadata ";
	const summaryInfo = doc.createElement("span");
	summaryInfo.textContent = "— " + countMetadataFields(metadata) + " fields found · saved " + formatDate(metadata.saved.date);
	summary.appendChild(summaryInfo);
	details.appendChild(summary);
	const savedRows = [
		["Title", metadata.saved.title],
		["Original URL", metadata.saved.url, true],
		["Saved", formatDate(metadata.saved.date) + " (" + metadata.saved.date + ")"],
		["Language", metadata.saved.language],
		["Last modified (server)", metadata.saved.lastModified]
	];
	appendSection(doc, details, "Saved page", savedRows);
	const summaryRows = Object.entries(metadata.summary).map(([key, value]) => [key, Array.isArray(value) ? value.join("; ") : value, /url$/i.test(key)]);
	appendSection(doc, details, "Summary", summaryRows);
	appendSection(doc, details, "Identifiers", Object.entries(metadata.identifiers).map(([key, value]) => [key.toUpperCase(), value, key == "doi" ? "https://doi.org/" + value : false]));
	GROUPS.forEach(group => {
		const values = metadata.meta[group.key];
		if (values) {
			appendSection(doc, details, group.label, Object.entries(values).map(([name, value]) => [name, Array.isArray(value) ? value.join("\n") : value, isURL(value)]));
		}
	});
	appendSection(doc, details, "Links", metadata.links.map(link => [link.rel + (link.type ? " (" + link.type + ")" : "") + (link.hreflang ? " [" + link.hreflang + "]" : ""), link.href, true]));
	if (metadata.jsonLd.length) {
		const heading = doc.createElement("h3");
		heading.textContent = "JSON-LD structured data (" + metadata.jsonLd.length + ")";
		details.appendChild(heading);
		const pre = doc.createElement("pre");
		pre.textContent = JSON.stringify(metadata.jsonLd, null, 2);
		details.appendChild(pre);
	}
	return container;
}

function appendSection(doc, parent, title, rows) {
	rows = rows.filter(([, value]) => value !== undefined && value !== null && value !== "");
	if (!rows.length) {
		return;
	}
	const heading = doc.createElement("h3");
	heading.textContent = title;
	parent.appendChild(heading);
	const table = doc.createElement("table");
	const tbody = doc.createElement("tbody");
	table.appendChild(tbody);
	rows.forEach(([name, value, link]) => {
		const row = doc.createElement("tr");
		const nameCell = doc.createElement("th");
		nameCell.textContent = name;
		const valueCell = doc.createElement("td");
		const text = String(value);
		const href = typeof link == "string" ? link : (link && isURL(text) ? text : null);
		if (href) {
			const anchor = doc.createElement("a");
			anchor.href = href;
			anchor.textContent = text;
			valueCell.appendChild(anchor);
		} else {
			text.split("\n").forEach((line, index) => {
				if (index) {
					valueCell.appendChild(doc.createElement("br"));
				}
				valueCell.appendChild(doc.createTextNode(line));
			});
		}
		row.appendChild(nameCell);
		row.appendChild(valueCell);
		tbody.appendChild(row);
	});
	parent.appendChild(table);
}

function getSummary(metadata) {
	const { citation = {}, dublinCore = {}, openGraph = {}, twitter = {}, general = {}, prism = {} } = metadata.meta;
	const jsonLdItems = flattenJsonLd(metadata.jsonLd);
	const article = jsonLdItems.find(item => /Article|Posting|Report|Paper|Book|WebPage|CreativeWork|Thesis|Chapter/i.test([].concat(item["@type"] || []).join(" "))) || {};
	const summary = {
		title: getFirst(citation, "citation_title") || getFirst(dublinCore, "dc.title", "dcterms.title") || getFirst(openGraph, "og:title") || article.headline || article.name || getFirst(twitter, "twitter:title") || metadata.saved.title,
		authors: getAll(citation, "citation_author").concat(getAll(dublinCore, "dc.creator", "dcterms.creator")),
		published: getFirst(citation, "citation_publication_date", "citation_date", "citation_online_date") || getFirst(dublinCore, "dc.date", "dcterms.date", "dcterms.issued", "dc.date.issued") || getFirst(openGraph, "article:published_time") || article.datePublished || getFirst(prism, "prism.publicationdate") || getFirst(general, "date", "pubdate", "publish-date", "publication_date"),
		modified: getFirst(openGraph, "article:modified_time", "og:updated_time") || article.dateModified || getFirst(dublinCore, "dcterms.modified"),
		publication: getFirst(citation, "citation_journal_title", "citation_conference_title", "citation_publisher") || getFirst(prism, "prism.publicationname") || getFirst(openGraph, "og:site_name") || getJsonLdName(article.publisher),
		publisher: getFirst(citation, "citation_publisher") || getFirst(dublinCore, "dc.publisher", "dcterms.publisher") || getJsonLdName(article.publisher),
		volume: getFirst(citation, "citation_volume") || getFirst(prism, "prism.volume"),
		issue: getFirst(citation, "citation_issue") || getFirst(prism, "prism.number"),
		pages: [getFirst(citation, "citation_firstpage"), getFirst(citation, "citation_lastpage")].filter(Boolean).join("–") || undefined,
		description: getFirst(dublinCore, "dc.description", "dcterms.abstract") || getFirst(openGraph, "og:description") || getFirst(general, "description") || article.description || getFirst(twitter, "twitter:description"),
		keywords: getFirst(citation, "citation_keywords") || getFirst(general, "keywords", "news_keywords") || getFirst(dublinCore, "dc.subject") || [].concat(article.keywords || []).join(", ") || undefined,
		type: getFirst(openGraph, "og:type") || getFirst(dublinCore, "dc.type", "dcterms.type") || [].concat(article["@type"] || []).join(", ") || undefined,
		language: getFirst(citation, "citation_language") || getFirst(dublinCore, "dc.language", "dcterms.language") || getFirst(openGraph, "og:locale") || metadata.saved.language,
		license: getFirst(dublinCore, "dc.rights", "dcterms.license", "dcterms.rights") || (metadata.links.find(link => link.rel == "license") || {}).href || getJsonLdName(article.license),
		pdfUrl: getFirst(citation, "citation_pdf_url"),
		canonicalUrl: (metadata.links.find(link => link.rel == "canonical") || {}).href || getFirst(openGraph, "og:url"),
		imageUrl: getFirst(openGraph, "og:image", "og:image:url", "og:image:secure_url") || getFirst(twitter, "twitter:image")
	};
	if (!summary.authors.length) {
		const jsonLdAuthors = [].concat(article.author || []).map(getJsonLdName).filter(Boolean);
		const metaAuthors = getAll(general, "author").concat(getAll(openGraph, "article:author"));
		summary.authors = jsonLdAuthors.length ? jsonLdAuthors : metaAuthors;
	}
	summary.authors = Array.from(new Set(summary.authors));
	if (!summary.authors.length) {
		delete summary.authors;
	}
	Object.keys(summary).forEach(key => {
		if (summary[key] === undefined || summary[key] === "" || summary[key] === null) {
			delete summary[key];
		} else if (typeof summary[key] == "string") {
			summary[key] = truncate(summary[key]);
		}
	});
	return summary;
}

function findDOI(metadata, pageURL) {
	const { citation = {}, dublinCore = {}, prism = {}, general = {} } = metadata.meta;
	const candidates = [
		getFirst(citation, "citation_doi"),
		getFirst(prism, "prism.doi"),
		...getAll(dublinCore, "dc.identifier", "dcterms.identifier"),
		getFirst(general, "doi", "bepress_citation_doi"),
		...metadata.links.map(link => link.href),
		pageURL
	];
	for (const candidate of candidates) {
		const match = candidate && String(candidate).match(DOI_REGEXP);
		if (match) {
			return decodeURIComponentSafe(match[1]).replace(/[.,;)]+$/, "");
		}
	}
}

function flattenJsonLd(items) {
	const result = [];
	const visit = item => {
		if (Array.isArray(item)) {
			item.forEach(visit);
		} else if (item && typeof item == "object") {
			result.push(item);
			if (item["@graph"]) {
				visit(item["@graph"]);
			}
			if (item.mainEntity) {
				visit(item.mainEntity);
			}
		}
	};
	visit(items);
	return result;
}

function getJsonLdName(value) {
	if (!value) {
		return undefined;
	}
	if (typeof value == "string") {
		return value;
	}
	if (Array.isArray(value)) {
		return value.map(getJsonLdName).filter(Boolean).join(", ") || undefined;
	}
	return value.name || value.url || value["@id"] || undefined;
}

function addValue(group, name, value) {
	const key = Object.keys(group).find(existingName => existingName.toLowerCase() == name.toLowerCase()) || name;
	value = truncate(value);
	if (group[key] === undefined) {
		group[key] = value;
	} else {
		const values = [].concat(group[key]);
		if (!values.includes(value)) {
			values.push(value);
		}
		group[key] = values.length == 1 ? values[0] : values;
	}
}

function getAll(group, ...names) {
	if (!group) {
		return [];
	}
	const lowerNames = names.map(name => name.toLowerCase());
	return Object.entries(group)
		.filter(([name]) => lowerNames.includes(name.toLowerCase().replace(/:/g, ".")) || lowerNames.includes(name.toLowerCase()))
		.flatMap(([, value]) => [].concat(value));
}

function getFirst(group, ...names) {
	return getAll(group, ...names)[0];
}

function clean(value) {
	return value ? String(value).replace(/\s+/g, " ").trim() : "";
}

function truncate(value) {
	return value.length > MAX_VALUE_LENGTH ? value.substring(0, MAX_VALUE_LENGTH) + "…" : value;
}

function isURL(value) {
	return typeof value == "string" && /^https?:\/\/\S+$/i.test(value);
}

function formatDate(isoDate) {
	try {
		return new Date(isoDate).toLocaleString();
		// eslint-disable-next-line no-unused-vars
	} catch (error) {
		return isoDate;
	}
}

function decodeURIComponentSafe(value) {
	try {
		return decodeURIComponent(value);
		// eslint-disable-next-line no-unused-vars
	} catch (error) {
		return value;
	}
}

function removeUndefined(object) {
	Object.keys(object).forEach(key => object[key] === undefined && delete object[key]);
}
