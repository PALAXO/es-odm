import _ from 'lodash';
import { esClient, esErrors } from './elasticsearch.js';
import logger from './logger.js';
import nconf from './config/config.js';
import { v4 as uuid } from 'uuid';

//The by-query and reindex APIs write in batches and answer 429 only once they give up on one of them - whatever they
//wrote before stays written, so repeating such a call would apply it again to the documents already processed
const BATCH_WRITING_FUNCTIONS = new Set([`updateByQuery`, `deleteByQuery`, `reindex`]);

/**
 * Returns how many documents a batch writing API reports as written before ES answered it with an error
 * @param functionName {string} Called function of the ES client wrapper
 * @param args {Array<*>} Arguments of the call, the first one names the client API in case of a raw call
 * @param error {*} Error of the call
 * @returns {number} Number of the written documents, zero for any other API
 */
function countWrittenDocuments(functionName, args, error) {
    const esFunction = (functionName === `call`) ? args[0] : functionName;
    if (!BATCH_WRITING_FUNCTIONS.has(esFunction)) {
        return 0;
    }

    //A request refused before it started answers with a plain error, without any of these counts
    const body = error?.meta?.body;
    return [body?.updated, body?.created, body?.deleted].reduce((sum, count) => sum + (_.isFinite(count) ? count : 0), 0);
}

/**
 * Serializes one bulk line the same way the "ndserialize" of the ES transport does
 * @param line {*} Bulk line - an operation or a payload
 * @returns {string} Serialized line, a string line is returned as it is
 */
function serializeBulkLine(line) {
    //"typeof" rather than "_.isString" - the transport passes through only primitive strings and serializes String objects
    if (typeof line === `string`) {
        return line;
    }

    try {
        //A value JSON can't represent serializes to "undefined", the transport sends it the same way
        return `${JSON.stringify(line)}`;
    } catch (e) {
        //The transport reports a failed serialization this way, keep the error type the callers know
        throw new esErrors.SerializationError(e.message, line);
    }
}

/**
 * Serializes the lines of a chunk and tells whether the request body built out of them exceeds the maximum size
 * The body consists of the lines in UTF-8, each one followed by a newline. The serialization stops as soon as the chunk
 * is proven larger than the maximum, so that a bulk far over the maximum is never held serialized as a whole. One or two
 * lines are serialized without measuring, they are sent whatever their size.
 * @param operations {Array<*>} Bulk operations
 * @param lines {Array<string>} Cache of the serialized lines, filled in on demand
 * @param byteLengths {Array<number>} Cache of the UTF-8 byte lengths of the lines including their newline, filled in on demand
 * @param start {number} Index of the first line of the chunk
 * @param end {number} Index after the last line of the chunk
 * @param maxBytes {number} Maximum size of the body in bytes
 * @returns {boolean} True when the chunk is larger than the maximum and must not be sent - its lines may be serialized
 *                    only partially then; false when all its lines are serialized and the chunk may be sent
 */
function serializeChunk(operations, lines, byteLengths, start, end, maxBytes) {
    const measure = (end - start) > 2;
    //Characters including the newlines - a UTF-16 code unit never takes more than three bytes in UTF-8, so as long as
    //three times this count is within the maximum, the chunk certainly fits and the exact size is not needed
    let characters = 0;
    //Exact size in bytes, counted only once the quick bound no longer proves the chunk fits
    let bytes = -1;

    for (let i = start; i < end; i++) {
        if (lines[i] === void 0) {
            lines[i] = serializeBulkLine(operations[i]);
        }
        if (!measure) {
            continue;
        }

        if (bytes < 0) {
            characters += lines[i].length + 1;
            if (3 * characters > maxBytes) {
                bytes = 0;
                for (let j = start; j <= i; j++) {
                    bytes += lineBytes(lines, byteLengths, j);
                }
            }
        } else {
            bytes += lineBytes(lines, byteLengths, i);
        }

        if (bytes > maxBytes) {
            return true;
        }
    }
    return false;
}

/**
 * Returns the UTF-8 byte length of a serialized line including its newline
 * @param lines {Array<string>} Serialized lines
 * @param byteLengths {Array<number>} Cache of the byte lengths, filled in on demand
 * @param index {number} Index of the line
 * @returns {number} Byte length
 */
function lineBytes(lines, byteLengths, index) {
    if (byteLengths[index] === void 0) {
        byteLengths[index] = Buffer.byteLength(lines[index], `utf8`) + 1;
    }
    return byteLengths[index];
}

/**
 * Halves the bulk size, keeping it even so that payload lines stay with their operation lines
 * @param bulkSize {number} Current bulk size
 * @returns {number} New bulk size
 */
function halveBulkSize(bulkSize) {
    let newBulkSize = Math.floor(bulkSize / 2);
    if ((newBulkSize % 2) === 1) {
        //Ensure this is even
        newBulkSize += 1;
    }
    return newBulkSize;
}

class MyAction {
    /**
     * @param action {string}
     * @param alias {string | Array<string>}
     */
    constructor(action, alias = void 0) {
        this._uuid = uuid();

        this.alias = alias;
        this.action = action;
        this.time = process.hrtime();

        this.parameters = void 0;
        this.summary = {
            esCalls: 0,
            contentLength: 0,
            calculatedTook: 0
        };

        logger.debug({
            action: this.action,
            alias: this.alias,
            type: `apiRequest`,
            msg: `ES-ODM function called.`,
            logId: this._uuid
        });
    }

    /**
     * Logs debug note
     * @param msg {string} Note message
     */
    note(msg) {
        logger.debug({
            action: this.action,
            alias: this.alias,
            type: `note`,
            msg: msg,
            logId: this._uuid
        });
    }

    /**
     * Logs parameters
     * @param parameters {Object} API parameters
     */
    logParams(parameters = {}) {
        this.parameters = parameters;

        logger.debug({
            action: this.action,
            alias: this.alias,
            type: `apiParams`,
            parameters: this.parameters,
            msg: `These parameters will be used.`,
            logId: this._uuid
        });
    }

    /**
     * Logs API response
     * @param additionalData {Object} Log additional data
     */
    finish(additionalData = {}) {
        const timeInFunction = process.hrtime(this.time);
        const totalTime = (timeInFunction[0] * 1000) + (timeInFunction[1] / 1000000);

        logger.info({
            action: this.action,
            alias: this.alias,
            type: `apiResponse`,
            parameters: this.parameters,
            summary: this.summary,
            totalTime: totalTime,
            ...additionalData,
            msg: `ES-ODM function finished.`,
            logId: this._uuid
        });

        const warningMessages = [];
        const downloadedB = nconf.get(`warning:downloadedB`);
        if ((downloadedB > 0) && (this.summary.contentLength >= downloadedB)) {
            warningMessages.push(`downloaded ${(this.summary.contentLength / 1048576).toFixed(2)} MiB during single ODM API request`);
        }

        const searchCalls = nconf.get(`warning:searchCalls`);
        if ((searchCalls > 0) && (this.action === `jointModelSearch` || this.action === `search`) && (this.summary.esCalls >= searchCalls)) {
            warningMessages.push(`used ${this.summary.esCalls} internal ES search calls to finish single ODM API request`);
        }

        if (warningMessages.length > 0) {
            let warningMessage = warningMessages.join(` AND `);
            warningMessage = `${warningMessage.charAt(0).toUpperCase()}${warningMessage.slice(1)}.`;
            logger.warn({
                action: this.action,
                alias: this.alias,
                type: `warning`,
                msg: warningMessage,
                logId: this._uuid
            });
        }
    }

    /**
     * Calls ES API
     * @param functionName {string} ES API function name
     * @param args {*} ES API function arguments
     * @returns {Promise<*>} ES API function response
     */
    async callEs(functionName, ...args) {
        let retryCounter = 0;

        //Read per call - "setConfiguration" may change the retry policy at runtime
        const retries = nconf.get(`es:retries`);

        while (true) {
            let shouldRetry = false;

            logger.trace({
                action: this.action,
                alias: this.alias,
                type: `esRequest`,
                esFunction: functionName,
                msg: `Calling ES API.`,
                logId: this._uuid
            });

            const start = process.hrtime();
            let result = void 0;
            try {
                result = await esClient[functionName](...args);
            } catch (e) {
                //Only 429 is repeated - ES answers it before executing anything, so the call is safe to send again, unless
                //it comes from a batch writing API which already wrote something. A 5xx carries no such guarantee and the
                //ES client retries it itself where it can.
                const writtenBeforeRejection = (e.statusCode === 429) ? countWrittenDocuments(functionName, args, e) : 0;
                if (writtenBeforeRejection > 0) {
                    logger.warn({
                        action: this.action,
                        alias: this.alias,
                        type: `429`,
                        esFunction: functionName,
                        msg: `ES returns error 429 after it already wrote ${writtenBeforeRejection} documents, the call is not repeated.`,
                        logId: this._uuid
                    });
                    throw e;
                } else if (e.statusCode === 429 && retryCounter < retries.maxRetries) {
                    shouldRetry = true;
                    logger.warn({
                        action: this.action,
                        alias: this.alias,
                        type: `429`,
                        esFunction: functionName,
                        msg: `ES returns error 429 - Too many requests, will try again.`,
                        logId: this._uuid
                    });

                } else {
                    logger.warn({
                        action: this.action,
                        alias: this.alias,
                        type: `esError`,
                        esFunction: functionName,
                        msg: `Calling ES API thrown an error '${e.toString()}'.`,
                        logId: this._uuid
                    });
                    throw e;
                }
            }
            const end = process.hrtime(start);
            const calculatedTook = (end[0] * 1000) + (end[1] / 1000000);

            //Streamed responses measure the transferred size themselves, the remaining ones are chunked only exceptionally
            const contentLength = result?.__contentLength ?? parseInt(result?.headers?.[`content-length`] ?? `0`, 10);
            const took = result?.body?.took ?? 0;

            this.summary.esCalls++;
            this.summary.contentLength += contentLength;
            this.summary.calculatedTook += calculatedTook;

            if (shouldRetry) {
                retryCounter++;
                const sleepTime = 100 * Math.pow(retries.base, retryCounter);
                await this._sleep(sleepTime);

            } else {
                logger.debug({
                    action: this.action,
                    alias: this.alias,
                    type: `esResponse`,
                    esFunction: functionName,

                    callNumber: this.summary.esCalls,
                    contentLength: contentLength,
                    took: took,
                    calculatedTook: calculatedTook,

                    msg: `ES API responded.`,
                    logId: this._uuid
                });

                return result;
            }
        }
    }

    /**
     * Closes Point in Time
     * @param id {string}
     * @returns {Promise<boolean>}
     */
    async closePIT(id) {
        try {
            const result = await this.callEs(`closePIT`, id);
            return result.body.succeeded;

        } catch (e) {
            return false;
        }
    }

    /**
     * Sends ES bulk request, splits it when it exceeds the configured maximum size ("es:bulk:maxSizeB") and handles
     * "Request Entity Too Large" and "Invalid string length"
     * It is necessary for the bulk elements to be of the same type, eg. you cannot mix save and delete requests
     * The lines are serialized chunk by chunk - a line which can't be serialized throws once its chunk is reached, the
     * chunks sent before it stay written
     * @param bulkSave {Array<{}>} Bulk operations, a string is sent as an already serialized line
     * @param refresh {boolean | string}
     * @param numberOfProcessed {number}
     * @param bulkSize {number}
     * @param responseCache {{took: number, errors: boolean, items: Array<Record<string, any>>}=} Merged response of the already sent chunks
     * @returns {Promise<{}>}
     */
    async sendBulk(bulkSave, refresh = true, numberOfProcessed = 0, bulkSize = bulkSave.length, responseCache = void 0) {
        if (bulkSave.length <= 0) {
            return {
                body: {
                    took: 0,
                    errors: false,
                    items: []
                }
            };
        }

        //Read per call - "setConfiguration" may change the maximum at runtime
        const maxBytes = nconf.get(`es:bulk:maxSizeB`);

        //Every line is serialized only once, when its chunk is about to be sent, and reused when the chunk is split - the
        //ES transport passes string lines through unchanged, so the sent body is the same as if it serialized them itself
        const lines = new Array(bulkSave.length);
        const byteLengths = new Array(bulkSave.length);

        while (numberOfProcessed < bulkSave.length) {
            const start = numberOfProcessed;
            const end = Math.min(start + bulkSize, bulkSave.length);

            //One or two lines are sent whatever their size - if they exceed the limit of ES, the call fails, either with the
            //413 handled below or with a connection error, as some ES versions close the connection without reading the body
            if (serializeChunk(bulkSave, lines, byteLengths, start, end, maxBytes)) {
                logger.warn({
                    action: this.action,
                    alias: this.alias,
                    type: `bulkTooLarge`,
                    esFunction: `bulk`,
                    msg: `The bulk payload exceeds the maximum size of ${maxBytes} bytes, will try again with split payload.`,
                    logId: this._uuid
                });

                //Halved from the chunk itself - a short tail chunk is never smaller than "bulkSize"
                bulkSize = halveBulkSize(end - start);
                continue;
            }

            const toProcess = (start === 0 && end === lines.length) ? lines : lines.slice(start, end);
            let response;
            try {
                response = await this.callEs(`bulk`, toProcess, refresh);
            } catch (e) {
                const isTooLarge = (e.meta?.statusCode === 413);
                if (isTooLarge || e.message === `Invalid string length`) {
                    //The refused chunk itself decides - a tail chunk may be shorter than "bulkSize"
                    if (toProcess.length <= 2) {
                        //Keep the status of the original failure, consumers map ES errors by it
                        const error = Error(`Bulk operation failed despite the bulk size is ${toProcess.length}.`, { cause: e });
                        if (!_.isNil(e.meta?.statusCode)) {
                            error.statusCode = e.meta.statusCode;
                            error.meta = e.meta;
                        }
                        throw error;
                    }

                    logger.warn({
                        action: this.action,
                        alias: this.alias,
                        type: (isTooLarge) ? `413` : `RangeError`,
                        esFunction: `bulk`,
                        msg: (isTooLarge) ?
                            `ES returns error 413 - Content Too Large, will try again with split payload.` :
                            `The bulk payload exceeds the maximum string length, will try again with split payload.`,
                        logId: this._uuid
                    });

                    bulkSize = halveBulkSize(toProcess.length);
                    continue;

                } else {
                    throw e;
                }
            }

            if (toProcess.length === bulkSave.length) {
                return response;
            }

            //The sent lines are not needed anymore, let them be collected while the rest of the bulk is processed
            lines.fill(void 0, start, end);

            if (_.isEmpty(responseCache)) {
                responseCache = {
                    took: response.body.took,
                    errors: response.body.errors,
                    items: response.body.items
                };
            } else {
                responseCache.took += response.body.took;
                if (!responseCache.errors && response.body.errors) {
                    responseCache.errors = true;
                }
                //concat instead of push(...items) - spread would overflow the call stack on huge batches
                responseCache.items = responseCache.items.concat(response.body.items);
            }

            numberOfProcessed = end;
        }

        return {
            body: responseCache
        };
    }

    /**
     * Returns promise that waits for given amount of time +- some drift
     * @param sleepTime {number} Sleep time
     * @returns {Promise<void>}
     */
    _sleep(sleepTime) {
        const drift = sleepTime / 5;
        const max = sleepTime + drift;
        const min = sleepTime - drift;

        const random = (Math.random() * (max - min)) + min;
        return new Promise((resolve) => {
            setTimeout(resolve, random);
        });
    }
}

export default MyAction;
