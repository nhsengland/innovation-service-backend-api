import type { CurrentElasticSearchDocumentType } from '../../schemas/innovation-record';
import type { IRSchemaService, NotifierService, RedisService, SQLConnectionService } from '../index';
import { DomainInnovationsService } from './domain-innovations.service';

describe('DomainInnovationsService search support fields', () => {
  const innovationId = '00000000-0000-4000-8000-000000000001';
  const unit = { unitId: '00000000-0000-4000-8000-000000000002', name: 'QA unit' };
  const organisation = { organisationId: '00000000-0000-4000-8000-000000000003', name: 'QA organisation' };

  it.each([undefined, innovationId])('emits empty support arrays for SQL null fields (innovationId: %s)', async id => {
    const sut = createService(null, null);
    const result = await read(sut, id);

    expect(result).toHaveProperty('engagingUnits', []);
    expect(result).toHaveProperty('engagingOrganisations', []);
    // Missing properties retain the old values in Elasticsearch partial updates.
    expect(JSON.parse(JSON.stringify(result))).toMatchObject({ engagingUnits: [], engagingOrganisations: [] });
  });

  it.each([undefined, innovationId])('preserves explicit SQL empty arrays (innovationId: %s)', async id => {
    const result = await read(createService('[]', '[]'), id);

    expect(result).toMatchObject({ engagingUnits: [], engagingOrganisations: [] });
  });

  it.each([undefined, innovationId])('preserves remaining engaging support (innovationId: %s)', async id => {
    const result = await read(createService(JSON.stringify([unit]), JSON.stringify([organisation])), id);

    expect(result).toMatchObject({ engagingUnits: [unit], engagingOrganisations: [organisation] });
  });

  function createService(engagingUnits: string | null, engagingOrganisations: string | null): DomainInnovationsService {
    const sqlConnectionService = {
      getConnection: () => ({
        getRepository: jest.fn(),
        query: jest.fn().mockResolvedValue([
          {
            id: innovationId,
            document: JSON.stringify({ INNOVATION_DESCRIPTION: {}, UNDERSTANDING_OF_NEEDS: {} }),
            engagingUnits,
            engagingOrganisations
          }
        ])
      })
    } as unknown as SQLConnectionService;
    const irSchemaService = {
      getSchema: async () => ({
        model: { cleanUpDocument: (document: unknown) => document, translateDocument: (document: unknown) => document }
      })
    } as unknown as IRSchemaService;

    return new DomainInnovationsService(
      sqlConnectionService,
      {} as NotifierService,
      irSchemaService,
      {} as RedisService
    );
  }

  async function read(
    sut: DomainInnovationsService,
    id?: string
  ): Promise<CurrentElasticSearchDocumentType | undefined> {
    return id ? sut.getESDocumentsInformation(id) : (await sut.getESDocumentsInformation())[0];
  }
});
