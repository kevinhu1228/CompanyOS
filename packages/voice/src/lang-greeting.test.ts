// A call's own greeting (?hello=, a Kortix phone number's) replaces only the disclosure's closing question: the exact
// disclosure words ("an AI voice assistant") are said in every language. Pure strings, no network.
import { expect, test } from 'bun:test'
import { greeted } from './lang'

test('the greeting follows the disclosure in place of its closing question', () => {
  expect(greeted("Hi, I'm Dr. Ava, an AI voice assistant. How can I help?", 'Thanks for calling Acme, how can I help?'))
    .toBe("Hi, I'm Dr. Ava, an AI voice assistant. Thanks for calling Acme, how can I help?")
  expect(greeted('Bonjour, je suis Ava, un assistant vocal IA. Comment puis-je vous aider ?', 'Merci d’appeler Acme.'))
    .toBe('Bonjour, je suis Ava, un assistant vocal IA. Merci d’appeler Acme.')
  expect(greeted('Hola, soy Ava, un asistente de voz con IA. ¿En qué puedo ayudarte?', 'Gracias por llamar.'))
    .toBe('Hola, soy Ava, un asistente de voz con IA. Gracias por llamar.')
})

test('a disclosure without a closing question is kept whole', () => {
  expect(greeted("Hi, I'm Ava, an AI voice assistant.", 'Thanks for calling.')).toBe("Hi, I'm Ava, an AI voice assistant. Thanks for calling.")
})
