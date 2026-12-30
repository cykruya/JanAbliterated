import { describe, it, expect } from 'vitest'
import { ContentType } from '@janhq/core'
import { newUserThreadContent } from '../completion'
import type { Attachment } from '@/types/attachment'

describe('newUserThreadContent — audio attachments', () => {
  it('emits an input_audio content part for wav audio', () => {
    const audio: Attachment = {
      name: 'clip.wav',
      type: 'audio',
      base64: 'QUFB',
      audioFormat: 'wav',
      mimeType: 'audio/wav',
      dataUrl: 'data:audio/wav;base64,QUFB',
      size: 1024,
    }
    const msg = newUserThreadContent('t1', 'hello', [audio], 'm1')
    const audioPart = msg.content.find(
      (c) => c.type === ContentType.InputAudio
    ) as any
    expect(audioPart).toBeDefined()
    expect(audioPart.input_audio).toEqual({ data: 'QUFB', format: 'wav' })
  })

  it('emits an input_audio content part for mp3 audio', () => {
    const audio: Attachment = {
      name: 'song.mp3',
      type: 'audio',
      base64: 'WlpaWg==',
      audioFormat: 'mp3',
      mimeType: 'audio/mpeg',
      dataUrl: 'data:audio/mpeg;base64,WlpaWg==',
      size: 2048,
    }
    const msg = newUserThreadContent('t1', 'listen', [audio])
    const audioPart = msg.content.find(
      (c) => c.type === ContentType.InputAudio
    ) as any
    expect(audioPart.input_audio).toEqual({ data: 'WlpaWg==', format: 'mp3' })
  })

  it('skips audio attachments missing base64 or format', () => {
    const broken: Attachment = {
      name: 'broken.wav',
      type: 'audio',
      audioFormat: 'wav',
      mimeType: 'audio/wav',
      size: 10,
    }
    const msg = newUserThreadContent('t1', 'hi', [broken])
    expect(msg.content.some((c) => c.type === ContentType.InputAudio)).toBe(
      false
    )
  })

  it('coexists with text and image attachments', () => {
    const image: Attachment = {
      name: 'pic.png',
      type: 'image',
      base64: 'AAA',
      mimeType: 'image/png',
      dataUrl: 'data:image/png;base64,AAA',
      size: 100,
    }
    const audio: Attachment = {
      name: 'clip.wav',
      type: 'audio',
      base64: 'QUFB',
      audioFormat: 'wav',
      mimeType: 'audio/wav',
      dataUrl: 'data:audio/wav;base64,QUFB',
      size: 1024,
    }
    const msg = newUserThreadContent('t1', 'with both', [image, audio], 'm1')
    const types = msg.content.map((c) => c.type)
    expect(types).toContain(ContentType.Text)
    expect(types).toContain(ContentType.Image)
    expect(types).toContain(ContentType.InputAudio)
  })
})

describe('newUserThreadContent — documents', () => {
  const doc = (more: Partial<Attachment>): Attachment => ({
    name: 'a.txt',
    type: 'document',
    path: 'C:\\Users\\me\\a.txt',
    ...more,
  })

  it('keeps what is included, and what is said of the others', () => {
    const msg = newUserThreadContent('t1', 'hi', [
      doc({ injectionMode: 'inline', inlineContent: 'text' }),
      doc({ name: 'b.zip', injectionMode: 'copied', note: 'at /work/b.zip' }),
    ])
    expect(msg.metadata).toEqual({
      inline_file_contents: [{ name: 'a.txt', content: 'text' }],
      file_notes: ['at /work/b.zip'],
    })
    const text = msg.content[0].text!.value
    expect(text).toContain('name: b.zip, mode: copied')
    // Where the original is, is nothing the model has to know.
    expect(text).not.toContain('Users')
  })

  it('leaves the metadata out if there is nothing to keep', () => {
    const msg = newUserThreadContent('t1', 'hi', [
      doc({ injectionMode: 'embeddings', id: '1' }),
    ])
    expect(msg.metadata).toBeUndefined()
  })
})
