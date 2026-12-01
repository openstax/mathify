const fs = require('fs')
const os = require('os')
const path = require('path')
const converter = require('../converter')
const mjnodeConverter = require('../mjnode')

async function captureMathMLError (mathContent, fixtureName) {
  const inputPath = path.join(os.tmpdir(), `mathify-mathml-error-${process.pid}-${fixtureName}.xhtml`)
  const outputPath = path.join(os.tmpdir(), `mathify-mathml-output-${process.pid}.xhtml`)
  const log = {
    info: jest.fn(),
    debug: jest.fn(),
    error: jest.fn()
  }

  fs.writeFileSync(inputPath, `
<html xmlns="http://www.w3.org/1999/xhtml">
  <body>
    <math xmlns="http://www.w3.org/1998/Math/MathML">
      ${mathContent}
    </math>
  </body>
</html>
`)

  const convertSpy = jest.spyOn(mjnodeConverter, 'convertMathML').mockImplementation(async (
    _log,
    mathEntries,
    _outputFormat,
    _total,
    _done,
    handleErrors
  ) => {
    handleErrors([[['MathML conversion failed'], mathEntries[0]]])
    throw new Error('An error occurred while converting math.')
  })

  try {
    await expect(
      converter.createMapOfMathMLElements(log, inputPath, null, outputPath, 'html', 1, false)
    ).rejects.toThrow('An error occurred while converting math.')

    return log.error.mock.calls.map(([message]) => JSON.parse(message))
  } finally {
    convertSpy.mockRestore()
    fs.unlinkSync(inputPath)
  }
}

test('Error logging finds data-sm within a MathML source', async () => {
  const errors = await captureMathMLError('<mi data-sm="./mathml-source">x</mi>', 'with-source')

  expect(errors).toEqual([{
    errors: ['MathML conversion failed'],
    tagName: 'math',
    'data-sm': './mathml-source'
  }])
})

test('Error logging handles MathML sources without data-sm', async () => {
  const errors = await captureMathMLError('<mi>x</mi>', 'without-source')

  expect(errors).toEqual([{
    errors: ['MathML conversion failed'],
    tagName: 'math'
  }])
})
