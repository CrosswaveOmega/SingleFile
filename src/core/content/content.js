/*
 * Copyright 2010-2020 Gildas Lormeau
 * contact : gildas.lormeau <at> gmail.com
 * 
 * This file is part of SingleFile.
 *
 *   The code in this file is free software: you can redistribute it and/or 
 *   modify it under the terms of the GNU Affero General Public License 
 *   (GNU AGPL) as published by the Free Software Foundation, either version 3
 *   of the License, or (at your option) any later version.
 * 
 *   The code in this file is distributed in the hope that it will be useful, 
 *   but WITHOUT ANY WARRANTY; without even the implied warranty of 
 *   MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the GNU Affero 
 *   General Public License for more details.
 *
 *   As additional permission under GNU AGPL version 3 section 7, you may 
 *   distribute UNMODIFIED VERSIONS OF THIS file without the copy of the GNU 
 *   AGPL normally required by section 4, provided you include this license 
 *   notice and a URL through which recipients can access the Corresponding 
 *   Source.
 */

/* global browser, document, location, navigator, setTimeout, addEventListener, URL, setInterval, clearInterval, Blob */

import * as download from "./../common/download.js";
import { fetch, frameFetch } from "./../../lib/single-file/fetch/content/content-fetch.js";
import * as ui from "./../../ui/content/content-ui.js";
import { onError, getOpenFileBar, openFile, setLabels } from "./../../ui/common/common-content-ui.js";
import * as yabson from "./../../lib/yabson/yabson.js";
import { extractMetadata, insertMetadata, countMetadataFields } from "./content-metadata.js";

const singlefile = globalThis.singlefile;
const bootstrap = globalThis.singlefileBootstrap;

const MOZ_EXTENSION_PROTOCOL = "moz-extension:";
const EMBEDDED_IMAGE_BUTTON_MESSAGE = browser.i18n.getMessage("topPanelEmbeddedImageButton");
const SHARE_PAGE_BUTTON_MESSAGE = browser.i18n.getMessage("topPanelSharePageButton");
const SHARE_SELECTION_BUTTON_MESSAGE = browser.i18n.getMessage("topPanelShareSelectionButton");
const ERROR_TITLE_MESSAGE = browser.i18n.getMessage("topPanelError");
const COPY_DETAILS_BUTTON_MESSAGE = browser.i18n.getMessage("topPanelCopyDetailsButton");

const SINGLE_FILE_PREFIX = "single-file-";
const WAIT_FOR_USERSCRIPT_PROPERTY_NAME = "_singleFile_waitForUserScript";
const ON_INIT_CAPTURE_EVENT_NAME = SINGLE_FILE_PREFIX + "on-init-capture";
// Local modification: names of the processing stages, shown in the verbose log
const STAGE_LABELS = [
	"Stage 1/5: preparing the page (styles, fonts, shadow DOM, canvases, form values, URLs)",
	"Stage 2/5: fetching and inlining stylesheets, images, fonts, scripts",
	"Stage 3/5: grouping duplicate images and fonts, processing frames",
	"Stage 4/5: removing unused font glyphs",
	"Stage 5/5: writing styles back, cleaning up, compressing HTML"
];
const LOGS_KEEP_DELAY_SUCCESS = 6000;
const LOGS_KEEP_DELAY_ERROR = 15000;

let processor, processing, downloadParser, openFileInfobar, scrollY, transform, overflow, lastStep;

setLabels({
	EMBEDDED_IMAGE_BUTTON_MESSAGE,
	SHARE_PAGE_BUTTON_MESSAGE,
	SHARE_SELECTION_BUTTON_MESSAGE,
	ERROR_TITLE_MESSAGE,
	COPY_DETAILS_BUTTON_MESSAGE
});

if (!bootstrap || !bootstrap.initializedSingleFile) {
	singlefile.init({ fetch, frameFetch });
	browser.runtime.onMessage.addListener(message => {
		if (message.method == "content.save" ||
			message.method == "content.cancelSave" ||
			message.method == "content.download" ||
			message.method == "content.getSelectedLinks" ||
			message.method == "content.error" ||
			message.method == "content.prompt" ||
			message.method == "content.beginScrollTo" ||
			message.method == "content.scrollTo" ||
			message.method == "content.endScrollTo") {
			return onMessage(message).catch(error => rejectWithStack(error));
		}
	});
	if (bootstrap) {
		bootstrap.initializedSingleFile = true;
	} else {
		globalThis.singlefileBootstrap = { initializedSingleFile: true };
		addEventListener("keydown", cancelSaveKeyListener, true);
		addEventListener("keyup", cancelSaveKeyListener, true);
	}
}

async function onMessage(message) {
	if (!location.href.startsWith(MOZ_EXTENSION_PROTOCOL)) {
		if (message.method == "content.save") {
			return { taskEnded: await savePage(message) };
		}
		if (message.method == "content.cancelSave") {
			if (processor) {
				processor.cancel();
				ui.onEndPage();
				if (openFileInfobar) {
					openFileInfobar.cancel();
					openFileInfobar = null;
				}
				browser.runtime.sendMessage({ method: "ui.processCancelled" });
			}
			if (message.options.loadDeferredContent) {
				singlefile.processors.lazy.resetZoomLevel(message.options);
			}
			return {};
		}
		if (message.method == "content.getSelectedLinks") {
			return {
				urls: ui.getSelectedLinks()
			};
		}
		if (message.method == "content.download") {
			if (!downloadParser) {
				downloadParser = yabson.getParser();
			}
			const result = await downloadParser.next(message.data);
			if (result.done) {
				downloadParser = null;
				try {
					await download.downloadPageForeground(result.value, {
						foregroundSave: result.value.foregroundSave,
						sharePage: result.value.sharePage,
					});
				} catch (error) {
					return {
						error: error && (error.message || error.toString())
					};
				} finally {
					await browser.runtime.sendMessage({ method: "downloads.end", taskId: result.value.taskId });
				}
			}
			return {};
		}
		if (message.method == "content.error") {
			const [errorMessage, ...stackLines] = String(message.error).split("\n");
			const stack = stackLines.concat(message.stack || []).join("\n");
			onError(errorMessage, message.link, getErrorDetails({ message: errorMessage, stack }));
			return {};
		}
		if (message.method == "content.prompt") {
			return ui.prompt(message.message, message.value);
		}
		if (message.method == "content.beginScrollTo") {
			scrollY = globalThis.scrollY;
			transform = document.documentElement.style.getPropertyValue("transform");
			overflow = document.documentElement.style.getPropertyValue("overflow");
			globalThis.scrollTo(0, 0);
			document.documentElement.style.setProperty("transform", "translateY(0px)");
			document.documentElement.style.setProperty("overflow", "hidden");
			return {};
		}
		if (message.method == "content.scrollTo") {
			document.documentElement.style.setProperty("transform", "translateY(-" + message.y + "px)");
			await new Promise(resolve => setTimeout(resolve, 500));
			return {};
		}
		if (message.method == "content.endScrollTo") {
			globalThis.scrollTo(0, scrollY);
			document.documentElement.style.setProperty("transform", transform);
			document.documentElement.style.setProperty("overflow", overflow);
			return {};
		}
	}
}

async function savePage(message) {
	const pingInterval = setInterval(() => {
		browser.runtime.sendMessage({ method: "ping" }).then(() => { });
	}, 15000);
	const options = message.options;
	let selectionFound, taskEnded = true;
	if (options.selected || options.optionallySelected) {
		selectionFound = await ui.markSelection(options.optionallySelected);
	}
	if (!processing && (!bootstrap || !bootstrap.pageInfo.processing)) {
		options.visitDate = bootstrap ? bootstrap.pageInfo.visitDate : new Date();
		if (options.optionallySelected && selectionFound) {
			options.selected = true;
		}
		if (!options.selected || selectionFound) {
			if (bootstrap) {
				bootstrap.pageInfo.processing = true;
			}
			processing = true;
			let logsDelay = 0;
			try {
				const pageData = await processPage(options);
				if (pageData) {
					const startTime = Date.now();
					ui.logVerbose("Handing " + formatSize(getContentSize(pageData.content)) + " to Firefox downloads as \"" + pageData.filename + "\"…", options, "step");
					await download.downloadPage(pageData, options);
					ui.logVerbose("Download started (" + ((Date.now() - startTime) / 1000).toFixed(2) + "s). Firefox saves it in your download folder" + (pageData.filename.includes("/") ? ", under \"" + pageData.filename.substring(0, pageData.filename.lastIndexOf("/")) + "/\"" : "") + ".", options, "info");
					ui.logVerbose("✓ Done: " + pageData.filename, options, "ok");
					logsDelay = LOGS_KEEP_DELAY_SUCCESS;
					taskEnded = false;
				}
			} catch (error) {
				if (!processor || !processor.cancelled) {
					console.error(error); // eslint-disable-line no-console
					const errorMessage = error && (error.message || error.toString());
					const errorDetails = getErrorDetails(error);
					ui.logVerbose("✗ Error: " + errorMessage, options, "error");
					logsDelay = LOGS_KEEP_DELAY_ERROR;
					browser.runtime.sendMessage({ method: "ui.processError", error: errorMessage, details: errorDetails });
					onError(errorMessage, undefined, errorDetails);
				}
			} finally {
				ui.onEndPage(true);
				ui.endLogs(processor && processor.cancelled ? 0 : logsDelay);
			}
		} else {
			browser.runtime.sendMessage({ method: "ui.processCancelled" });
		}
		processing = false;
		if (bootstrap) {
			bootstrap.pageInfo.processing = false;
		}
	}
	clearInterval(pingInterval);
	return taskEnded;
}

function cancelSave() {
	browser.runtime.sendMessage({ method: "downloads.cancel" });
}

function getErrorDetails(error) {
	const details = ["SingleFile " + browser.runtime.getManifest().version, navigator.userAgent, location.href];
	if (lastStep !== undefined) {
		details.push(lastStep < 3 ? "Step " + (lastStep + 1) + " / 3" : "Steps completed");
	}
	if (error) {
		const errorMessage = error.message || error.toString();
		let errorText = (error.name ? error.name + ": " : "") + errorMessage;
		if (error.stack) {
			errorText = error.stack.includes(errorMessage) ? error.stack : errorText + "\n" + error.stack;
		}
		if (error.remoteStack) {
			errorText += "\n" + error.remoteStack;
		}
		details.push(errorText);
	}
	return details.join("\n");
}

async function sendMessage(message) {
	try {
		return await browser.runtime.sendMessage(message);
	} catch (error) {
		const [errorMessage, ...stackLines] = String(error && (error.message || error.toString())).split("\n");
		const wrappedError = new Error(errorMessage + " (" + message.method + ")");
		wrappedError.remoteStack = stackLines.join("\n");
		throw wrappedError;
	}
}

function rejectWithStack(error) {
	const message = (error && (error.message || error.toString())) || "Unexpected error";
	const wrappedError = new Error(error && error.stack ? message + "\n" + error.stack : message);
	wrappedError.__singleFileError = true;
	return Promise.reject(wrappedError);
}

function cancelSaveKeyListener(event) {
	if (event.key == "Escape" && globalThis.singlefileBootstrap.cancelSave) {
		event.preventDefault();
		event.stopPropagation();
		if (event.type == "keyup") {
			globalThis.singlefileBootstrap.cancelSave();
		}
	}
}

async function processPage(options) {
	const frames = singlefile.processors.frameTree;
	let framesSessionId;
	singlefile.helper.initDoc(document);
	ui.onStartPage(options, cancelSave);
	lastStep = undefined;
	const processStartTime = Date.now();
	ui.logVerbose("Saving current page: " + (document.title || "(untitled)"), options, "step");
	ui.logVerbose("URL: " + location.href, options);
	ui.logVerbose("Options: " + describeOptions(options), options);
	let metadata;
	try {
		metadata = extractMetadata(document, options.url || location.href, options.saveDate || options.visitDate);
		ui.logVerbose("Metadata: " + countMetadataFields(metadata) + " fields found" + describeMetadata(metadata), options);
	} catch (error) {
		ui.logVerbose("Metadata extraction failed: " + (error && error.message), options, "warn");
	}
	processor = new singlefile.SingleFile(options);
	const preInitializationPromises = [];
	let index = 0, maxIndex = 0, initializing, resourcesStartTime;
	options.onprogress = async event => {
		const { options } = event.detail;
		if (!processor.cancelled) {
			if (event.type == event.RESOURCES_INITIALIZING) {
				if (!initializing && options.insertEmbeddedScreenshotImage && options.compressContent) {
					initializing = true;
					ui.setVisible(false);
					const screenshotBlobURI = await sendMessage({
						method: "tabs.getScreenshot",
						width: document.documentElement.scrollWidth,
						height: document.documentElement.scrollHeight,
						innerHeight: globalThis.innerHeight
					});
					ui.setVisible(true);
					ui.onInsertingEmbeddedImage(options);
					options.embeddedImage = new Uint8Array(await (await fetch(screenshotBlobURI)).arrayBuffer());
					URL.revokeObjectURL(screenshotBlobURI);
					ui.onInsertEmbeddedImage(options);
				}
			}
			if (event.type == event.RESOURCES_INITIALIZED) {
				maxIndex = event.detail.max;
				resourcesStartTime = Date.now();
				ui.logVerbose("Found " + maxIndex + " external resource" + (maxIndex == 1 ? "" : "s") + " to fetch and embed", options, "step");
				if (options.loadDeferredContent) {
					singlefile.processors.lazy.resetZoomLevel(options);
				}
			}
			if (event.type == event.RESOURCES_INITIALIZED || event.type == event.RESOURCE_LOADED) {
				if (event.type == event.RESOURCE_LOADED) {
					index++;
					ui.logVerbose("[" + index + "/" + maxIndex + "] " + shortenURL(event.detail.url), options, "resource");
					if (index == maxIndex && resourcesStartTime) {
						ui.logVerbose("All resources fetched in " + ((Date.now() - resourcesStartTime) / 1000).toFixed(2) + "s", options, "info");
					}
				}
				if (!options.silent) {
					await sendMessage({ method: "ui.processProgress", index, maxIndex });
				}
				ui.onLoadResource(index, maxIndex, options);
			} else if (event.detail.frame) {
				if (event.type == event.PAGE_LOADED) {
					ui.logVerbose("Processing frame: " + shortenURL(event.detail.pageURL), options, "info");
				}
			} else {
				if (event.type == event.PAGE_LOADING) {
					ui.onPageLoading();
					ui.logVerbose("Cloning the page document…", options);
				} else if (event.type == event.PAGE_LOADED) {
					ui.onLoadPage();
					ui.logVerbose("Page document cloned", options);
				} else if (event.type == event.PAGE_ENDED) {
					ui.logVerbose("Serializing the page to a single HTML file…", options);
				}
				if (event.type == event.STAGE_STARTED) {
					ui.logVerbose(STAGE_LABELS[event.detail.step] || ("Stage " + (event.detail.step + 1)), options, "step");
				} else if (event.type == event.STAGE_ENDED) {
					ui.logVerbose("  stage " + (event.detail.step + 1) + " done", options);
				}
				if (event.type == event.STAGE_STARTED) {
					if (event.detail.step < 3) {
						lastStep = event.detail.step;
						ui.onStartStage(event.detail.step, options);
					}
				} else if (event.type == event.STAGE_ENDED) {
					if (event.detail.step < 3) {
						lastStep = event.detail.step + 1;
						ui.onEndStage(event.detail.step, options);
					}
				}
			}
		}
	};
	const waitForUserScript = globalThis[WAIT_FOR_USERSCRIPT_PROPERTY_NAME];
	if (options.userScriptEnabled && waitForUserScript) {
		await waitForUserScript(ON_INIT_CAPTURE_EVENT_NAME, options);
	}
	const cancelProcessor = processor.cancel.bind(processor);
	if (options.insertEmbeddedImage && options.compressContent) {
		ui.onInsertingEmbeddedImage(options);
		openFileInfobar = getOpenFileBar();
		const cancelled = await openFileInfobar.display();
		if (!cancelled) {
			options.embeddedImage = await openFile({ accept: "image/*" });
			openFileInfobar.hide();
		}
		ui.onInsertEmbeddedImage(options);
	}
	if (!options.saveRawPage && !processor.cancelled) {
		let lazyLoadPromise;
		if (options.loadDeferredContent) {
			lazyLoadPromise = singlefile.processors.lazy.process(options);
			ui.onLoadingDeferResources(options);
			ui.logVerbose("Scrolling through the page to load lazy (deferred) images and content…", options, "step");
			lazyLoadPromise.then(() => {
				if (!processor.cancelled) {
					ui.onLoadDeferResources(options);
					ui.logVerbose("Deferred content loaded", options);
				}
			});
			if (options.loadDeferredContentBeforeFrames) {
				await lazyLoadPromise;
			}
		}
		if (!options.removeFrames && frames && globalThis.frames) {
			let frameTreePromise;
			if (options.loadDeferredContent) {
				frameTreePromise = new Promise(resolve => globalThis.setTimeout(() => resolve(frames.getAsync(options)), options.loadDeferredContentBeforeFrames || !options.loadDeferredContent ? 0 : options.loadDeferredContentMaxIdleTime));
			} else {
				frameTreePromise = frames.getAsync(options);
			}
			ui.onLoadingFrames(options);
			ui.logVerbose("Collecting frame (iframe) contents…", options, "step");
			frameTreePromise.then(frameTree => {
				if (!processor.cancelled) {
					ui.onLoadFrames(options);
					ui.logVerbose("Frames collected: " + (frameTree && frameTree.length ? frameTree.length : 0), options);
				}
			});
			if (options.loadDeferredContentBeforeFrames) {
				options.frames = await new Promise(resolve => {
					processor.cancel = function () {
						cancelProcessor();
						resolve([]);
					};
					frameTreePromise.then(resolve);
				});
			} else {
				preInitializationPromises.push(frameTreePromise);
			}
		}
		if (options.loadDeferredContent && !options.loadDeferredContentBeforeFrames) {
			preInitializationPromises.push(lazyLoadPromise);
		}
	}
	if (!options.loadDeferredContentBeforeFrames && !processor.cancelled) {
		[options.frames] = await new Promise(resolve => {
			const preInitializationAllPromises = Promise.all(preInitializationPromises);
			processor.cancel = function () {
				cancelProcessor();
				resolve([[]]);
			};
			preInitializationAllPromises.then(() => resolve(preInitializationAllPromises));
		});
	}
	if (options.delayBeforeProcessing) {
		await new Promise(resolve => setTimeout(resolve, options.delayBeforeProcessing * 1000));
	}
	framesSessionId = options.frames && options.frames.sessionId;
	const selectedFrame = options.frames && options.frames.find(frameData => frameData.requestedFrame);
	options.win = globalThis;
	if (selectedFrame) {
		options.content = selectedFrame.content;
		options.url = selectedFrame.baseURI;
		options.canvases = selectedFrame.canvases;
		options.fonts = selectedFrame.fonts;
		options.stylesheets = selectedFrame.stylesheets;
		options.images = selectedFrame.images;
		options.posters = selectedFrame.posters;
		options.videos = selectedFrame.videos;
		options.usedFonts = selectedFrame.usedFonts;
		options.shadowRoots = selectedFrame.shadowRoots;
		options.adoptedStyleSheets = selectedFrame.adoptedStyleSheets;
		options.worklets = selectedFrame.worklets;
	} else {
		options.doc = document;
	}
	if (!processor.cancelled) {
		await processor.run();
	}
	if (!processor.cancelled && metadata) {
		try {
			const processedDocument = processor.runner && processor.runner.getDocument();
			if (insertMetadata(processedDocument, metadata)) {
				ui.logVerbose("Metadata block inserted at the top of the file (visible table + JSON in <head>)", options, "info");
			} else {
				ui.logVerbose("Metadata could not be inserted: processed document not available", options, "warn");
			}
		} catch (error) {
			ui.logVerbose("Metadata insertion failed: " + (error && error.message), options, "warn");
		}
	}
	if (framesSessionId) {
		frames.cleanup(framesSessionId);
	}
	let page;
	if (!processor.cancelled) {
		if (options.confirmInfobarContent) {
			options.infobarContent = ui.prompt("Infobar content", options.infobarContent) || "";
		}
		page = await processor.getPageData();
		if (options.selected || options.optionallySelected) {
			ui.unmarkSelection();
		}
		ui.logVerbose("Page processed in " + ((Date.now() - processStartTime) / 1000).toFixed(2) + "s, file size " + formatSize(getContentSize(page.content)), options, "step");
		logStats(page.stats, options);
		ui.onEndPage(true);
		if (options.displayStats) {
			console.log("SingleFile stats"); // eslint-disable-line no-console
			console.table(page.stats); // eslint-disable-line no-console
		}
	}
	if (options.delayAfterProcessing) {
		await new Promise(resolve => setTimeout(resolve, options.delayAfterProcessing * 1000));
	}
	return page;
}

// Local modification: helpers for the verbose log

function describeOptions(options) {
	const flags = [
		["deferred content", options.loadDeferredContent],
		["frames", !options.removeFrames],
		["remove hidden elements", options.removeHiddenElements],
		["remove unused styles", options.removeUnusedStyles],
		["remove unused fonts", options.removeUnusedFonts],
		["compress HTML", options.compressHTML],
		["block scripts", options.blockScripts],
		["block videos", options.blockVideos],
		["save favicon", options.saveFavicon]
	];
	return flags.map(([label, value]) => label + " " + (value ? "on" : "off")).join(", ");
}

function describeMetadata(metadata) {
	const parts = Object.entries(metadata.meta).map(([group, values]) => group + " " + Object.keys(values).length);
	if (metadata.jsonLd.length) {
		parts.push("JSON-LD " + metadata.jsonLd.length);
	}
	if (metadata.links.length) {
		parts.push("links " + metadata.links.length);
	}
	if (metadata.identifiers.doi) {
		parts.push("DOI " + metadata.identifiers.doi);
	}
	return parts.length ? " (" + parts.join(", ") + ")" : "";
}

function logStats(stats, options) {
	if (stats && stats.processed) {
		const parts = Object.keys(stats.processed)
			.filter(key => stats.processed[key] || (stats.discarded && stats.discarded[key]))
			.map(key => key + ": " + stats.processed[key] + (stats.discarded && stats.discarded[key] ? " (" + stats.discarded[key] + " discarded)" : ""));
		if (parts.length) {
			ui.logVerbose("Stats: " + parts.join(", "), options);
		}
	}
}

function getContentSize(content) {
	if (typeof content == "string") {
		return new Blob([content]).size;
	}
	if (content && content.byteLength !== undefined) {
		return content.byteLength;
	}
	if (content && content.length !== undefined) {
		return content.length;
	}
	return 0;
}

function formatSize(size) {
	if (size < 1024) {
		return size + " B";
	}
	if (size < 1024 * 1024) {
		return (size / 1024).toFixed(1) + " KB";
	}
	return (size / (1024 * 1024)).toFixed(2) + " MB";
}

function shortenURL(url) {
	if (!url) {
		return "";
	}
	if (url.startsWith("data:")) {
		return url.substring(0, 40) + "… (data URI)";
	}
	return url.length > 160 ? url.substring(0, 157) + "…" : url;
}
