const path = require('path')
const fileExists = require('file-exists')
const { XMLSerializer } = require('@xmldom/xmldom')
const { scanXML, looseTagEq } = require('./scan-xml')
const { PARAS } = require('./paras')
const sax = require('sax')

const fs = require('fs')
const mjnodeConverter = require('./mjnode')
const hljs = require('highlight.js')
const hljsLineNumbers = require('./hljs-line-numbers')
const { parseXML, ancestorOrSelf } = require('./dom-utils')
const SRE = require('speech-rule-engine')
const { assertTrue } = require('./helpers')

// Status codes
const STATUS_CODE = {
  OK: 0,
  ERROR: 111
}

const getSpeech = (log, mml) => {
  const prepareMath = (parent) => {
    for (let i = 0; i < parent.childNodes.length;) {
      const node = parent.childNodes[i]
      if (
        looseTagEq(node?.tagName ?? '', 'mtr') &&
        node.childNodes &&
        node.childNodes.length === 0
      ) {
        node.parentNode.removeChild(node)
        continue
      }
      if (node.childNodes) prepareMath(node)
      i++
    }
  }
  try {
    prepareMath(mml)
    const mathNoNs = cleanNamespaces(mml, [], true)
    return SRE.toSpeech(mathNoNs)
  } catch (e) {
    log.error(e)
    return 'Equation'
  }
}

const makeMathErrorHandler = (inputPath, log) => (errorPairs) => {
  const xmlString = fs.readFileSync(inputPath, { encoding: 'utf-8' })
  const xmlDoc = parseXML(xmlString, 'text/html')
  const elements = Object.values(xmlDoc.getElementsByTagName('*'))
  errorPairs.forEach(([err, match]) => {
    const matchInfo = { errors: err, tagName: match.node.name }
    const { attributes } = match.node
    let element
    if ('data-math' in attributes) {
      const dataMath = attributes['data-math']
      element = elements.find((el) => el.getAttribute('data-math') === dataMath)
    }
    // If we found an element, walk up the tree and try to gather useful information
    if (element) {
      const targetAttributes = [
        'data-sm',
        'data-math',
        'data-injected-from-url',
        'data-injected-from-nickname',
        'data-injected-from-version'
      ]
      for (const el of ancestorOrSelf(element)) {
        targetAttributes.forEach((attrName) => {
          matchInfo[attrName] = matchInfo[attrName] || el.getAttribute(attrName)
        })
        if (matchInfo['data-sm']) break
      }
    } else {
      // MathML entries don't have a data-math attribute to match back to a
      // source element, so look for a source marker within the failing math.
      const mathDoc = parseXML(match.mathSource, 'text/html')
      const mathElements = Object.values(mathDoc.getElementsByTagName('*'))
      const sourceElement = mathElements.find((el) => el.getAttribute('data-sm'))
      if (sourceElement) matchInfo['data-sm'] = sourceElement.getAttribute('data-sm')
    }
    log.error(JSON.stringify(matchInfo, Object.keys(matchInfo).filter((k) => matchInfo[k]), 2))
  })
}

const createMapOfMathMLElements = async (log, inputPath, cssPath, outputPath, outputFormat, batchSize, highlight) => {
  const timeOfStart = new Date().getTime()

  // Check that the XHTML and CSS files exist
  if (!fileExists.sync(inputPath)) {
    log.error(`Input XHTML file not found: "${inputPath}"`)
    return STATUS_CODE.ERROR
  }
  if (cssPath && !fileExists.sync(cssPath)) {
    log.error(`Input CSS file not found: "${cssPath}"`)
    return STATUS_CODE.ERROR
  }

  const parser = sax.parser(true)
  const output = path.resolve(outputPath)
  const mathEntries = []
  const codeEntries = []
  // Keep an array of all the replacements in the order they appeared in within the file
  const sortedReplacements = []
  let head

  log.info('Opening XHTML file (may take a few minutes)')
  log.debug(`Opening "${inputPath}"`)
  const inputContent = fs.createReadStream(inputPath).setEncoding('utf8')
  log.debug(`Opened "${inputPath}"`)

  const matchers = [
    { attr: 'data-math' }
  ]

  if (outputFormat === 'html') {
    matchers.push({ tag: 'head' })
  }

  // I fear what might happen if we try to convert from mathml to mathml
  if (outputFormat !== 'mathml') {
    log.debug('Adding matcher for mathml...')
    matchers.push({ tag: 'math' })
  }

  if (highlight) {
    log.debug('Adding matchers for code highlighting...')

    const tags = ['pre', 'code']
    const attributes = ['data-lang', 'lang']

    for (let i = 0; i < tags.length; i++) {
      for (let j = 0; j < attributes.length; j++) {
        matchers.push({ tag: tags[i], attr: attributes[j] })
      }
    }
  }

  scanXML(
    parser,
    matchers,
    match => {
      if (looseTagEq(match.node.name, 'math') || 'data-math' in match.node.attributes) {
        const replacement = {
          mathSource: 'data-math' in match.node.attributes
            ? match.node.attributes['data-math']
            : match.element,
          posStart: match.posStart,
          posEnd: match.posEnd,
          node: match.node
        }
        mathEntries.push(replacement)
        sortedReplacements.push(replacement)
      } else if (looseTagEq(match.node.name, 'head')) {
        /* istanbul ignore next */
        if (head !== undefined) {
          throw new Error('Encountered two head elements')
        }
        head = match
        sortedReplacements.push(match)
      } else {
        codeEntries.push(match)
        sortedReplacements.push(match)
      }
    }
  )
  await new Promise((resolve, reject) => {
    parser.onerror = err => reject(err)
    inputContent.on('error', err => reject(err))
    inputContent.on('data', chunk => parser.write(chunk))
    inputContent.on('end', () => resolve())
  })
  log.debug(`Parsed "${inputPath}"`)

  // Prepare code highlighting
  await highlightCodeElements(codeEntries)

  const allUniqueCss = new Set()
  const handleErrors = makeMathErrorHandler(inputPath, log)
  for (let batch = 0; batch < Math.ceil(mathEntries.length / batchSize); batch++) {
    const start = batchSize * batch
    const end = Math.min(batchSize * batch + batchSize, mathEntries.length)
    log.info(`Converting math elements ${start} to ${end} of ${mathEntries.length}`)
    const uniqueCss = await mjnodeConverter.convertMathML(log, mathEntries.slice(start, end), outputFormat, mathEntries.length, start, handleErrors)
    allUniqueCss.add(uniqueCss)
  }

  if (outputFormat === 'svg') {
    const mathml = []
    const mmlConvertBatch = []
    for (let idx = 0; idx < mathEntries.length; idx++) {
      const entry = mathEntries[idx]
      if (entry.node.attributes && 'data-math' in entry.node.attributes) {
        mmlConvertBatch.push({ ...entry, idx })
        mathml.push(undefined)
      } else {
        mathml.push(entry.mathSource)
      }
    }
    if (mmlConvertBatch.length > 0) {
      const originalSize = mmlConvertBatch.length
      log.info('Converting TeX entries to mathml...')
      while (mmlConvertBatch.length > 0) {
        const done = originalSize - mmlConvertBatch.length
        const batch = mmlConvertBatch.splice(0, batchSize)
        await mjnodeConverter.convertMathML(log, batch, 'mathml', batch.length, done, handleErrors)
        // insert mathml representation of the original TeX math
        batch.forEach(({ substitution, idx }) => { mathml[idx] = substitution })
      }
    }
    log.info('Inserting speech...')
    const serializer = new XMLSerializer()
    for (let idx = 0; idx < mathEntries.length; idx++) {
      const entry = mathEntries[idx]
      const mathSource = mathml[idx]
      const svg = parseXML(entry.substitution).documentElement
      const mml = parseXML(mathSource).documentElement
      // SRE doesn't seem to like namespaces
      const speech = getSpeech(log, mml)
      assertTrue(svg.tagName === 'svg', `Expected svg, got: "${svg.tagName}"`)
      const id = `svg-title-${idx + 1}`
      const title = parseXML(`<title id="${id}">${speech}</title>`).documentElement
      const children = svg.childNodes
      for (let i = 0; i < children.length;) {
        const node = children[i]
        if (node.tagName === 'title') {
          node.parentNode.removeChild(node)
          continue
        }
        i++
      }
      svg.setAttribute('aria-labelledby', id)
      svg.appendChild(title)
      entry.substitution = serializer.serializeToString(svg)
    }
  }

  if (head !== undefined) {
    head.substitution = `${head.element.slice(0, -7)}<style><![CDATA[\n${[...allUniqueCss.keys()].join('\n')}\n]]></style></head>`
  }
  log.info('Updating content...')
  await new Promise((resolve, reject) => {
    const reader = fs.createReadStream(inputPath).setEncoding('utf8')
    const writer = fs.createWriteStream(outputPath)
    writer.on('error', err => reject(err))
    reader.on('error', err => reject(err))
    writer.on('finish', () => resolve())
    PARAS(sortedReplacements, reader, writer)
  })

  log.info(`Content saved. Open "${output}" to see converted file.`)

  const timeOfEndInSec = (new Date().getTime() - timeOfStart) / 1000
  const timeOfEndInMin = timeOfEndInSec > 60 ? Math.round(timeOfEndInSec / 60) : 0
  let timeOfEnd = ''

  if (timeOfEndInMin) {
    /* istanbul ignore next */
    timeOfEnd = `${timeOfEndInMin} minutes and ${timeOfEndInSec % 60} seconds.`
  } else {
    timeOfEnd = `${timeOfEndInSec} seconds.`
  }

  log.debug(`Script was running for: ${timeOfEnd}`)
  return STATUS_CODE.OK
}

function cleanNamespaces (el, keepNamespaces, cleanPrefix = false) {
  const serializer = new XMLSerializer()
  let serialized = serializer.serializeToString(el)
  Object.values(el.attributes)
    .filter(attr =>
      attr.name &&
      attr.name.startsWith('xmlns') &&
      keepNamespaces.indexOf(attr.name) === -1
    )
    .map(attr => [attr.name.split(':')[1], ` ${attr.name}="${attr.value}"`])
    .forEach(([prefix, nsDecl]) => {
      serialized = serialized.replace(nsDecl, '')
      if (cleanPrefix) {
        serialized = serialized
          .replace(new RegExp(`<\s*${prefix}:`, 'g'), '<')
          .replace(new RegExp(`<\s*/\s*${prefix}:`, 'g'), '</')
      }
    })
  return serialized
}

function getLanguage (el, attr) {
  return el.getAttribute(attr).toLowerCase()
}

function mergeAttributes (attributes, to) {
  Object.entries(attributes).forEach(([k, v]) => {
    let newValue = v
    const existingValue = to.getAttribute(k)
    if (
      existingValue != null &&
      existingValue.length > 0 &&
      newValue !== existingValue
    ) {
      /* istanbul ignore else */
      if (k === 'class') {
        newValue = [newValue, existingValue].join(' ')
      } else {
        // Class should be the only thing table is created with atm
        throw new Error(`Could not combine existing value for ${k}`)
      }
    }
    to.setAttribute(k, newValue)
  })
}

async function highlightCodeElements (codeEntries) {
  codeEntries.forEach(entry => {
    let el = parseXML(entry.element).documentElement
    // List of supported language classes: https://github.com/highlightjs/highlight.js/blob/master/SUPPORTED_LANGUAGES.md
    const language = getLanguage(el, 'data-lang') || getLanguage(el, 'lang')
    const hasLineNumbers = el.getAttribute('class').indexOf('line-numbering') !== -1
    const inputCode = el.textContent
    let outputHtml = hljs.highlight(language, inputCode).value
    if (hasLineNumbers) {
      outputHtml = hljsLineNumbers.addCodeLineNumbers(outputHtml)
      el = parseXML(outputHtml).documentElement
      mergeAttributes(entry.node.attributes, el)
    } else {
      const newNode = parseXML(`<tempElement xmlns="http://www.w3.org/1999/xhtml">${outputHtml}</tempElement>`).documentElement
      el.removeChild(el.firstChild)
      Array.from(newNode.childNodes).forEach(child => el.appendChild(child))
    }
    const localNamespaces = Object.keys(entry.node.attributes).filter(k => k.startsWith('xmlns'))
    entry.substitution = cleanNamespaces(el, localNamespaces)
  })
}

module.exports = {
  createMapOfMathMLElements,
  STATUS_CODE
}
