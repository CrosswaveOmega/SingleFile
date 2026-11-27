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

/* global browser, singlefile, URL, fetch, document, Blob */

import * as bookmarks from "./bookmarks.js";
import * as business from "./business.js";
import * as archiveStore from "./archive-store.js";
import * as editor from "./editor.js";
import { sendMessage } from "./tabs-util.js";
import * as ui from "./../../ui/bg/index.js";
import { download } from "./download-util.js";
import * as yabson from "./../../lib/yabson/yabson.js";
// Local modification: the archive module is bundled into the background script instead of
// being loaded at runtime with import()
import { createPagesArchive } from "single-file-core/single-file-archive.js";

const partialContents = new Map();
const tabData = new Map();
const viewerBlobURLs = new Map();
const CONFLICT_ACTION_SKIP = "skip";
const CONFLICT_ACTION_UNIQUIFY = "uniquify";
const REGEXP_ESCAPE = /([{}()^$&.*?/+|[\\\\]|\]|-)/g;
const ZIP_SCRIPT_PATH = "/lib/single-file-zip.min.js";
const SELF_EXTRACTING_ARCHIVE_MIME_TYPE = "text/html";
const ARCHIVE_MIME_TYPE = "application/zip";
const ARCHIVE_FAILURE_COUNT_MESSAGE = " tab(s) could not be saved in the archive: ";
const ARCHIVE_FAILURE_SEPARATOR = ", ";
// Local modification: all cloud upload destinations (Google Drive, Dropbox, GitHub, WebDAV, S3, MCP,
// REST form API) and the Woleet proof of existence were removed. Pages are only saved to disk,
// or to the clipboard. The companion app (native messaging) was removed as well.

browser.tabs.onRemoved.addListener(tabId => {
	const blobURL = viewerBlobURLs.get(tabId);
	if (blobURL) {
		viewerBlobURLs.delete(tabId);
		URL.revokeObjectURL(blobURL);
	}
});

business.setArchiveEndCallback(downloadArchive);

export {
	onMessage,
	downloadPage,
	testSkipSave,
	saveArchive,
	encodeSharpCharacter
};

async function onMessage(message, sender) {
	if (message.method.endsWith(".download")) {
		return downloadTabPage(message, sender.tab);
	}
	if (message.method.endsWith(".end")) {
		business.onSaveEnd(message.taskId);
		return {};
	}
	if (message.method.endsWith(".getInfo")) {
		return business.getTasksInfo();
	}
	if (message.method.endsWith(".cancel")) {
		if (message.taskId) {
			await business.cancelTask(message.taskId);
		} else {
			business.cancel(sender.tab.id);
		}
		return {};
	}
	if (message.method.endsWith(".cancelAll")) {
		await business.cancelAllTasks();
		return {};
	}
	if (message.method.endsWith(".pause")) {
		await business.pauseTasks();
		return {};
	}
	if (message.method.endsWith(".resume")) {
		await business.resumeTasks();
		return {};
	}
	if (message.method.endsWith(".saveUrls")) {
		return business.saveUrls(message.urls, {}, message.profileName);
	}
}

async function downloadTabPage(message, tab) {
	const tabId = tab.id;
	let contents;
	const messageBlob = message.blob instanceof Blob && message.blob.size ? message.blob : null;
	if (messageBlob || message.blobURL) {
		try {
			if (message.compressContent) {
				const buffer = messageBlob ? await messageBlob.arrayBuffer() : await (await fetch(message.blobURL)).arrayBuffer();
				message.pageData = await yabson.parse(new Uint8Array(buffer));
				await downloadCompressedContent(message, tab);
			} else {
				const blob = messageBlob || await (await fetch(message.blobURL)).blob();
				if (!messageBlob) {
					message.url = message.blobURL;
				}
				await downloadContent(blob, tab, tab.incognito, message);
			}
			// eslint-disable-next-line no-unused-vars
		} catch (error) {
			return { error: true };
		}
	} else if (message.compressContent) {
		let parser = tabData.get(tabId);
		if (!parser) {
			parser = yabson.getParser();
			tabData.set(tabId, parser);
		}
		if (message.data) {
			await parser.next(new Uint8Array(message.data));
		} else {
			tabData.delete(tabId);
			const result = await parser.next();
			const message = result.value;
			await downloadCompressedContent(message, tab);
		}
	} else {
		if (message.truncated) {
			contents = partialContents.get(tabId);
			if (!contents) {
				contents = [];
				partialContents.set(tabId, contents);
			}
			contents.push(message.content);
			if (message.finished) {
				partialContents.delete(tabId);
			}
		} else if (message.content) {
			contents = [message.content];
		}
		if (!message.truncated || message.finished) {
			await downloadContent(new Blob(contents, { type: message.mimeType }), tab, tab.incognito, message);
		}
	}
	return {};
}

async function downloadContent(blob, tab, incognito, message) {
	const tabId = tab.id;
	try {
		let skipped;
		let response;
		if (message.openEditor) {
			ui.onEdit(tabId);
			await editor.open({ tabIndex: tab.index + 1, filename: message.filename, content: await blob.text(), url: message.originalUrl });
		} else if (message.saveToClipboard) {
			message.content = await blob.text();
			saveToClipboard(message);
		} else {
			const testSkip = await testSkipSave(message.filename, message);
			skipped = testSkip.skipped;
			if (!skipped) {
				message.filenameConflictAction = testSkip.filenameConflictAction;
				if (!message.url) {
					message.url = URL.createObjectURL(blob);
				}
				response = await downloadPage(message, {
					confirmFilename: message.confirmFilename,
					incognito,
					filenameConflictAction: message.filenameConflictAction,
					filenameReplacementCharacter: message.filenameReplacementCharacter,
					filenameReplacedCharacters: message.filenameReplacedCharacters,
					filenameReplacementCharacters: message.filenameReplacementCharacters,
					promptConflictingFilename: filename => promptConflictingFilename(tabId, filename),
					bookmarkId: message.bookmarkId,
					replaceBookmarkURL: message.replaceBookmarkURL,
					includeInfobar: message.includeInfobar,
					openInfobar: message.openInfobar,
					animateInfobar: message.animateInfobar,
					infobarPositionAbsolute: message.infobarPositionAbsolute,
					infobarPositionTop: message.infobarPositionTop,
					infobarPositionBottom: message.infobarPositionBottom,
					infobarPositionLeft: message.infobarPositionLeft,
					infobarPositionRight: message.infobarPositionRight
				});
				if (!response) {
					throw new Error("upload_cancelled");
				}
			}
		}
		if (message.bookmarkId && message.replaceBookmarkURL && response && response.url) {
			await bookmarks.update(message.bookmarkId, { url: response.url });
		}
		ui.onEnd(tabId);
		if (message.openSavedPage && !message.openEditor && !skipped) {
			await openViewerTab(tab, URL.createObjectURL(blob));
		}
	} catch (error) {
		if (!error.message || error.message != "upload_cancelled") {
			console.error(error); // eslint-disable-line no-console
			ui.onError(tabId, error.message, error.link, error.stack);
		}
	} finally {
		if (message.url) {
			URL.revokeObjectURL(message.url);
		}
	}
}

async function downloadCompressedContent(message, tab) {
	const tabId = tab.id;
	try {
		const pageData = message.pageData;
		const archivePage = { tab, message, url: pageData.url || tab.url, title: pageData.title };
		if (business.addArchivePage(message.taskId, archivePage)) {
			const blob = await singlefile.processors.compression.process(pageData, {
				url: archivePage.url,
				tabId,
				disableCompression: message.disableCompression
			});
			if (archivePage.persistent) {
				await archiveStore.add({
					size: blob.size,
					position: archivePage.position,
					url: archivePage.url,
					title: archivePage.title,
					filename: message.filename,
					date: Date.now()
				}, blob);
				archivePage.saved = true;
			} else {
				archivePage.blob = blob;
			}
			message.pageData = message.blob = null;
			ui.onEnd(tabId);
		} else if (!message.archiveTask) {
			const blob = await singlefile.processors.compression.process(pageData, {
				insertTextBody: message.insertTextBody,
				url: pageData.url || tab.url,
				createRootDirectory: message.createRootDirectory,
				tabId,
				selfExtractingArchive: message.selfExtractingArchive,
				disableCompression: message.disableCompression,
				extractDataFromPage: message.extractDataFromPage,
				preventAppendedData: message.preventAppendedData,
				maxAppendedDataLength: message.maxAppendedDataLength,
				insertCanonicalLink: message.insertCanonicalLink,
				insertMetaNoIndex: message.insertMetaNoIndex,
				insertMetaCSP: message.insertMetaCSP,
				password: message.password,
				embeddedImage: message.embeddedImage
			});
			await saveCompressedContent(blob, pageData.mimeType, message, tab);
		}
	} catch (error) {
		onDownloadError(tabId, error);
	} finally {
		if (message.url) {
			URL.revokeObjectURL(message.url);
		}
	}
}

async function downloadArchive(archive) {
	const pages = archive.pages.filter(page => page && page.blob);
	if (pages.length) {
		const { tab, message, saveOptions } = pages[0];
		await saveArchive(pages, Object.assign({}, message, saveOptions), tab);
		if (archive.failedTabs.length) {
			const { tab: displayedTab } = pages.find(page => page.tab.active) || pages[0];
			ui.onError(displayedTab.id, archive.failedTabs.length + ARCHIVE_FAILURE_COUNT_MESSAGE + archive.failedTabs.map(failedTab => failedTab.url).join(ARCHIVE_FAILURE_SEPARATOR));
		}
	}
}

async function saveArchive(pages, message, tab) {
	const mimeType = message.selfExtractingArchive ? SELF_EXTRACTING_ARCHIVE_MIME_TYPE : ARCHIVE_MIME_TYPE;
	const archiveMessage = Object.assign({}, message, { url: null });
	try {
		const content = await createPagesArchive(pages.map(page => ({
			url: page.url,
			title: page.title,
			getData: async () => new Uint8Array(await (page.blob || await archiveStore.getData(page.id)).arrayBuffer())
		})), {
			selfExtractingArchive: message.selfExtractingArchive,
			extractDataFromPage: message.extractDataFromPage,
			preventAppendedData: message.preventAppendedData,
			maxAppendedDataLength: message.maxAppendedDataLength,
			insertCanonicalLink: message.insertCanonicalLink,
			insertMetaNoIndex: message.insertMetaNoIndex,
			insertMetaCSP: message.insertMetaCSP,
			insertSingleFileComment: true,
			dedupPages: message.archiveDedupPages,
			markUnarchivedLinks: message.archiveMarkUnarchivedLinks,
			pageTransitions: message.archivePageTransitions,
			createRootDirectory: message.createRootDirectory,
			zipScript: await (await fetch(ZIP_SCRIPT_PATH)).text(),
			tocPage: message.archiveTableOfContents
		});
		await saveCompressedContent(new Blob([content], { type: mimeType }), mimeType, archiveMessage, tab);
	} catch (error) {
		onDownloadError(tab.id, error);
	} finally {
		if (archiveMessage.url) {
			URL.revokeObjectURL(archiveMessage.url);
		}
	}
}

function onDownloadError(tabId, error) {
	if (!error.message || error.message != "upload_cancelled") {
		console.error(error); // eslint-disable-line no-console
		ui.onError(tabId, error.message, error.link, error.stack);
	}
}

async function saveCompressedContent(blob, mimeType, message, tab) {
	const tabId = tab.id;
	let skipped;
	let response;
	if (message.openEditor) {
		ui.onEdit(tabId);
		await editor.open({
			tabIndex: tab.index + 1,
			filename: message.filename,
			content: Array.from(new Uint8Array(await blob.arrayBuffer())),
			compressContent: message.compressContent,
			selfExtractingArchive: message.selfExtractingArchive,
			disableCompression: message.disableCompression,
			extractDataFromPage: message.extractDataFromPage,
			insertTextBody: message.insertTextBody,
			insertMetaCSP: message.insertMetaCSP,
			embeddedImage: message.embeddedImage,
			url: message.originalUrl
		});
	} else if (message.foregroundSave || !message.backgroundSave || message.sharePage) {
		const response = await downloadPageForeground(message.taskId, message.filename, blob, mimeType, tabId, {
			foregroundSave: true,
			sharePage: message.sharePage
		});
		if (response.error) {
			throw new Error(response.error);
		}
	} else {
		const testSkip = await testSkipSave(message.filename, message);
		skipped = testSkip.skipped;
		if (!skipped) {
			message.filenameConflictAction = testSkip.filenameConflictAction;
			message.url = URL.createObjectURL(blob);
			response = await downloadPage(message, {
				confirmFilename: message.confirmFilename,
				incognito: tab.incognito,
				filenameConflictAction: message.filenameConflictAction,
				filenameReplacementCharacter: message.filenameReplacementCharacter,
				filenameReplacedCharacters: message.filenameReplacedCharacters,
				filenameReplacementCharacters: message.filenameReplacementCharacters,
				promptConflictingFilename: filename => promptConflictingFilename(tabId, filename),
				bookmarkId: message.bookmarkId,
				replaceBookmarkURL: message.replaceBookmarkURL,
				includeInfobar: message.includeInfobar,
				openInfobar: message.openInfobar,
				animateInfobar: message.animateInfobar,
				infobarPositionAbsolute: message.infobarPositionAbsolute,
				infobarPositionTop: message.infobarPositionTop,
				infobarPositionBottom: message.infobarPositionBottom,
				infobarPositionLeft: message.infobarPositionLeft,
				infobarPositionRight: message.infobarPositionRight
			});
		}
	}
	if (message.bookmarkId && message.replaceBookmarkURL && response && response.url) {
		await bookmarks.update(message.bookmarkId, { url: response.url });
	}
	ui.onEnd(tabId);
	if (message.openSavedPage && !message.openEditor && !skipped) {
		await openViewerTab(tab, URL.createObjectURL(blob), { compressed: true });
	}
}

async function openViewerTab(tab, blobURL, { compressed } = {}) {
	const createTabProperties = { active: true, url: "/src/ui/pages/viewer.html?" + (compressed ? "compressed&" : "") + "blobURI=" + blobURL, windowId: tab.windowId };
	if (tab.index != null) {
		createTabProperties.index = tab.index + 1;
	}
	const viewerTab = await browser.tabs.create(createTabProperties);
	viewerBlobURLs.set(viewerTab.id, blobURL);
}

function encodeSharpCharacter(path) {
	return path.replace(/#/g, "%23");
}

function getRegExp(string) {
	return string.replace(REGEXP_ESCAPE, "\\$1");
}

async function testSkipSave(filename, options) {
	let skipped, filenameConflictAction = options.filenameConflictAction;
	if (filenameConflictAction == CONFLICT_ACTION_SKIP) {
		if (await fileExists(filename)) {
			skipped = true;
		} else {
			filenameConflictAction = CONFLICT_ACTION_UNIQUIFY;
		}
	}
	return { skipped, filenameConflictAction };
}

async function fileExists(filename) {
	const downloadItems = await browser.downloads.search({
		filenameRegex: "(\\\\|/)" + getRegExp(filename) + "$",
		exists: true
	});
	return Boolean(downloadItems.length);
}

function promptFilename(tabId, filename) {
	return sendMessage(tabId, { method: "content.prompt", message: "Filename conflict, please enter a new filename", value: filename });
}

async function promptConflictingFilename(tabId, filename) {
	while (filename && await fileExists(filename)) {
		filename = await promptFilename(tabId, filename);
	}
	return filename;
}

async function downloadPage(pageData, options) {
	const downloadInfo = {
		url: pageData.url,
		saveAs: options.confirmFilename,
		filename: pageData.filename,
		conflictAction: options.filenameConflictAction
	};
	if (options.incognito) {
		downloadInfo.incognito = true;
	}
	const downloadData = await download(downloadInfo, options);
	if (downloadData.filename) {
		let url = downloadData.filename;
		if (!url.startsWith("file:")) {
			if (url.startsWith("/")) {
				url = url.substring(1);
			}
			url = "file:///" + encodeSharpCharacter(url);
		}
		return { url };
	}
	if (downloadData.cancelled) {
		business.cancelTask(pageData.taskId);
	}
}

function saveToClipboard(pageData) {
	const command = "copy";
	document.addEventListener(command, listener);
	document.execCommand(command);
	document.removeEventListener(command, listener);

	function listener(event) {
		event.clipboardData.setData(pageData.mimeType, pageData.content);
		event.clipboardData.setData("text/plain", pageData.content);
		event.preventDefault();
	}
}

async function downloadPageForeground(taskId, filename, content, mimeType, tabId, { foregroundSave, sharePage } = {}) {
	const serializer = yabson.getSerializer({
		filename,
		taskId,
		foregroundSave,
		sharePage,
		content: await content.arrayBuffer(),
		mimeType
	});
	for await (const data of serializer) {
		await sendMessage(tabId, {
			method: "content.download",
			data: Array.from(data)
		});
	}
	return sendMessage(tabId, { method: "content.download" });
}