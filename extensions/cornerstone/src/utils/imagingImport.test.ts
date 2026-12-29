import { TextDecoder, TextEncoder } from 'util';
import dcmjs from 'dcmjs';
import DicomFileUploader, { UploadStatus } from './DicomFileUploader';
import { startUploadQueue } from './dicomUploadQueue';
import { dicomFile } from './testUtils/dicomUploadFixtures';

jest.mock('@ohif/core', () =>
  jest.requireActual('../../../../platform/core/src/services/_shared/pubSubServiceInterface')
);

// dcmjs uses the browser's text codecs, which jsdom does not provide.
Object.assign(globalThis, { TextEncoder, TextDecoder });

const mrClass = '1.2.840.10008.5.1.4.1.1.4';
const series = '1.2.826.0.1.3680043.10.1000.1.1';

// Make synthetic MR slices larger than the 64 KiB prefix inspected by the uploader.
// A different last pixel makes sending the first slice twice observable.
function mrSlice(instance: number): ArrayBuffer {
  const sop = series + '.' + instance;
  const dict = new dcmjs.data.DicomDict({
    '00020002': { vr: 'UI', Value: [mrClass] },
    '00020003': { vr: 'UI', Value: [sop] },
    '00020010': { vr: 'UI', Value: ['1.2.840.10008.1.2.1'] },
  });
  dict.dict = dcmjs.data.DicomMetaDictionary.denaturalizeDataset({
    SOPClassUID: mrClass,
    SOPInstanceUID: sop,
    StudyInstanceUID: '1.2.826.0.1.3680043.10.1000.1',
    SeriesInstanceUID: series,
    InstanceNumber: instance,
    Modality: 'MR',
    BodyPartExamined: 'BREAST',
    PatientID: 'SYNTH-VER-001',
    Rows: 256,
    Columns: 256,
    PhotometricInterpretation: 'MONOCHROME2',
    SamplesPerPixel: 1,
    BitsAllocated: 16,
    BitsStored: 16,
    HighBit: 15,
    PixelRepresentation: 0,
  });
  const pixels = new Uint16Array(256 * 256);
  pixels[pixels.length - 1] = instance;
  dict.upsertTag('7FE00010', 'OW', [pixels.buffer]);
  return dict.write();
}

it('sends both complete MR slices from a mixed upload and skips unsupported files [VER-001.4]', async () => {
  const first = mrSlice(1);
  const second = mrSlice(2);
  const nifti = new Uint8Array(352);
  new DataView(nifti.buffer).setInt32(0, 348, true);
  nifti.set([110, 43, 49, 0], 344); // NIfTI-1 single-file signature
  const dicom = jest.fn().mockResolvedValue({});
  const source = { store: { dicom } };
  const files = [
    new File([first], 'IM0001'),
    new File([nifti], 'volume.dcm'),
    dicomFile('index', '1.2.840.10008.1.3.10'),
    new File(['PK\x03\x04'], 'export.zip'),
    new File([], 'empty.dcm'),
    new File([second], 'IM0002.dcm'),
  ];
  const uploads = files.map(file => new DicomFileUploader(file, source));
  await startUploadQueue(uploads, 1).done;

  expect(uploads.map(upload => upload.getStatus())).toEqual([
    UploadStatus.Success,
    UploadStatus.Skipped,
    UploadStatus.Skipped,
    UploadStatus.Skipped,
    UploadStatus.Failed,
    UploadStatus.Success,
  ]);
  expect(uploads.map(upload => upload.getIssue()?.code)).toEqual([
    undefined,
    'unsupported-nifti',
    'dicom-directory',
    'archive',
    'empty-file',
    undefined,
  ]);
  expect(dicom).toHaveBeenCalledTimes(2);
  expect(first.byteLength).toBeGreaterThan(64 * 1024);
  expect(Buffer.compare(Buffer.from(dicom.mock.calls[0][0]), Buffer.from(first))).toBe(0);
  expect(Buffer.compare(Buffer.from(dicom.mock.calls[1][0]), Buffer.from(second))).toBe(0);
});

async function expectStorageRejection(reason: number, description: string) {
  // Failed SOP Sequence with an instance-level Failure Reason.
  const dicom = jest.fn().mockResolvedValue({
    '00081198': { Value: [{ '00081197': { Value: [reason] } }] },
  });
  const uploader = new DicomFileUploader(new File([mrSlice(1)], 'scan.dcm'), {
    store: { dicom },
  });
  await expect(uploader.load()).rejects.toMatchObject({
    issue: { code: 'storage-rejected', disposition: 'failed' },
  });
  expect(dicom).toHaveBeenCalledTimes(1);
  expect(uploader.getStatus()).toBe(UploadStatus.Failed);
  expect(uploader.getIssue()?.message).toContain(description);
}

it('reports a rejected SOP class even when the STOW request resolves [VER-001.5]', async () => {
  await expectStorageRejection(0x0122, 'SOP class');
});

it('reports a rejected transfer syntax even when the STOW request resolves [VER-001.5]', async () => {
  await expectStorageRejection(0xc122, 'transfer syntax');
});
