import { mergeDomains } from '../catalog.ts';
import appearance from './appearance.ts';
import commands from './commands.ts';
import common from './common.ts';
import details from './details.ts';
import errors from './errors.ts';
import entry from './entry.ts';
import settings from './settings.ts';
import sharing from './sharing.ts';
import studio from './studio.ts';
import upload from './upload.ts';

export const domains = { appearance, commands, common, details, errors, entry, settings, sharing, studio, upload };
export default mergeDomains(domains);
