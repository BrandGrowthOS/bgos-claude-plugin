/** Run with Bun. An optional directory supplies the seven original downloads for an offline replay. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readOutboundFiles } from '../lib/email-outbound-files.ts'

const samples = [
  {
    name: 'data.csv',
    title: 'NOAA monthly carbon dioxide data',
    source: 'https://gml.noaa.gov/webdata/ccgg/trends/co2/co2_mm_mlo.csv',
    sha256: '163cadae3baa6dec7d3ae066108b50d1018a78447b1b6fc2b6e3936465549d16',
  },
  {
    name: 'weekday.pdf',
    title: 'Chapel Hill Transit weekday A timetable',
    source: 'https://www.chapelhillnc.gov/files/assets/town/v/2/transit/documents/bus-routes-and-schedules/weekdays/260508_a-route.pdf',
    sha256: '4a7c0cddf54d4b1e50ac5a86d9c26282d3ff400c2ef153db542b032df8ccab8b',
  },
  {
    name: 'prices.pdf',
    title: 'Ohio state printing price list',
    source: 'https://dam.assets.ohio.gov/image/upload/das.ohio.gov/buying-selling/state-printing-and-mail-services/copy-center/Price_list-State_Printing_and_Mail-FY27_Rev_08-05-26.pdf',
    sha256: '14a2b082a5e9b13badfd404c194e7997e232740eddb3b1923bffb5af8ce36848',
  },
  {
    name: 'invoice.xlsx',
    title: 'Smartsheet blank invoice',
    source: 'https://www.smartsheet.com/sites/default/files/IC-Blank-Invoice-Template-8563.xlsx',
    sha256: '365b29bf2b6937117a2b87ea91e0e69f6a347c1eda78871e8e46334e692efa1a',
  },
  {
    name: 'seating.pdf',
    title: 'City of Albuquerque balcony seating chart',
    source: 'https://www.cabq.gov/artsculture/kimo/documents/balconyseatingforprint.pdf',
    sha256: '6b7307f604347acc24ba0dab2c55a6e5cf8157f8471731032fc089ddfa2c4e23',
  },
  {
    name: 'agenda.docx',
    title: 'Smartsheet basic project meeting agenda',
    source: 'https://www.smartsheet.com/sites/default/files/2023-10/IC-Basic-Project-Meeting-Agenda-11860_WORD.docx',
    sha256: 'eccd66dac370e908e37480e86a5dd7e9c8ced33d5cfa3f0454e0f87011d0205c',
  },
  {
    name: 'agenda.xlsx',
    title: 'Smartsheet basic project meeting agenda',
    source: 'https://www.smartsheet.com/sites/default/files/2023-10/IC-Basic-Project-Meeting-Agenda-11860.xlsx',
    sha256: '5d61882166ed57b7a7c929eafd9740cc68263d1baa05fbcc58425a02a71eaa98',
  },
]

const sourceDirectory = process.argv[2]
const home = mkdtempSync(join(tmpdir(), 'public-attachments-'))
try {
  for (const sample of samples) {
    let bytes: Buffer
    if (sourceDirectory) {
      bytes = readFileSync(join(sourceDirectory, sample.name))
    } else {
      const response = await fetch(sample.source, { signal: AbortSignal.timeout(30_000) })
      assert.ok(response.ok, `${sample.title} returned HTTP ${response.status}`)
      bytes = Buffer.from(await response.arrayBuffer())
    }
    const digest = createHash('sha256').update(bytes).digest('hex')
    assert.equal(digest, sample.sha256, `Source bytes changed for ${sample.title}`)
    const path = join(home, sample.name)
    writeFileSync(path, bytes)
    const result = await readOutboundFiles([path], { home, secrets: [] })
    assert.ok(result.ok, result.ok ? '' : result.error)
    assert.equal(result.files.length, 1)
    assert.ok(bytes.equals(result.files[0]!.bytes), sample.name)
    console.log(`GO ${sample.name} ${bytes.length} bytes ${digest}`)
  }
} finally {
  rmSync(home, { recursive: true, force: true })
}
